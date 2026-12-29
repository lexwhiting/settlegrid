import type { Collection, JSCodeshift, MemberExpression } from 'jscodeshift'
import { buildBilledCall, monetize, type BilledHelper } from './billing.js'
import {
  isAlreadySgWrap,
  looksLikeFunction,
} from './shared.js'
import { findMethodCalls, type RestFramework } from './routers.js'
import type { Codemod, CodemodContext } from './runner.js'

// Method names on express / hono / koa / fastify app instances that
// register HTTP route handlers. `use` is excluded — it's for middleware,
// not a billable endpoint. So is `options`: browsers send those requests
// before a cross-origin call, and never with a key.
const REST_METHODS = new Set([
  'get',
  'post',
  'put',
  'delete',
  'patch',
  'head',
  'all',
])

/** Koa sends the answer after its handlers are done. `billed()` can't follow that, so Koa routes are reported. */
type Converted = Exclude<RestFramework, 'koa'>

/**
 * How each framework calls a handler, and how a refused call is answered. A call
 * is charged if the handler answers it without an error status (400 or above).
 * Only `x-api-key` is passed on: `authorization` can hold the app's own token.
 */
const HELPERS: Record<Converted, Pick<BilledHelper, 'params' | 'setup' | 'body'>> = {
  express: {
    setup: `  // Express calls a function with four parameters only after an error, and tells it by their number.
  if (handler.length > 3) return handler
`,
    params: ['req', 'res', 'next'],
    body: `    // Another billed route answered this request, and then passed it on: don't charge again.
    const charged = Symbol.for('settlegrid.charged')
    if (req[charged]) return (async () => handler(req, res, next))().catch(next)
    let served/*: boolean | undefined*/
    try {
      // The call is over when the response is, not when the handler returns: it may still wait for a callback.
      await sg.wrap(() => new Promise/*:: <void>*/((resolve, reject) => {
        const settle = (ok/*: boolean*/) => {
          served = served ?? (ok && res.statusCode < 400 && !req[charged])
          req[charged] = req[charged] || served
          return served ? resolve() : reject(new Error('not served'))
        }
        // The handler failed (res.sendFile() and res.render() call req.next), or left the request to another route: don't charge.
        const passOn = (...args/*: unknown[]*/) => {
          settle((!args[0] || args[0] === 'route' || args[0] === 'router') && answered)
          req.next = outerNext
          next(...args)
        }
        const outerNext = req.next
        req.next = passOn
        let answered = false // by the handler: headers alone don't count, nor what middleware sent before
        const watch = (send/*: any*/) => (...args/*: any[]*/) => {
          const [isOpen, sent] = [!res.writableEnded, send.apply(res, args)]
          answered = answered || isOpen
          return sent
        }
        Object.assign(res, { write: watch(res.write), end: watch(res.end) })
        for (const event of ['finish', 'close']) res.on(event, () => queueMicrotask(() => settle(answered)))
        new Promise((done) => done(handler(req, res, passOn))).catch((error) => passOn(error || new Error('Rejected promise')))
      }), options)({}, { headers: { 'x-api-key': req.headers['x-api-key'] } })
    } catch (error) {
      if (served === false) return
      if (res.headersSent || !(error instanceof SettleGridError)) next(error)
      else res.status(error.statusCode).json({ error: error.message })
    }`,
  },
  fastify: {
    params: ['this', 'request', 'reply'],
    body: `    const notServed = new Error('not served')
    let started = false
    return new Promise((resolve, reject) => {
      sg.wrap(() => new Promise/*:: <void>*/((charge, skip) => {
        started = true
        const failed = () => skip(notServed)
        // The call is over when the response is: Fastify can still fail to send what the handler returns.
        const { raw, send, callNotFound } = reply
        const settle = () => (answered && raw.statusCode < 400 ? charge() : failed())
        for (const event of ['finish', 'close']) raw.on(event, () => queueMicrotask(settle))
        let answered = false // headers alone don't count
        const watch = (write/*: any*/) => (...args/*: any[]*/) => {
          const [isOpen, sent] = [!raw.writableEnded, write.apply(raw, args)]
          answered = answered || isOpen
          return sent
        }
        Object.assign(raw, { write: watch(raw.write), end: watch(raw.end) })
        // The app's own error handler can answer a failed call without an error status.
        let sending = false
        let value/*: any*/
        reply.send = (...args/*: any[]*/) => {
          const [payload] = args
          // A second answer replaces one that Fastify couldn't send, unless it is what the handler returned.
          const isSecond = sending && (args.length === 0 || payload !== value) && !raw.headersSent
          if (isSecond || payload instanceof Error) failed()
          sending = true
          if (typeof payload?.on === 'function') payload.on('error', failed) // a stream that breaks off
          return send.apply(reply, args)
        }
        reply.callNotFound = () => {
          failed()
          return callNotFound.call(reply)
        }
        const returned = handler.call(this, request, reply)
        Promise.resolve(returned).then((result) => (value = result), failed)
        // A handler that returns nothing replies from a callback: wait for that.
        resolve(returned === undefined ? reply : returned)
      }), options)({}, { headers: { 'x-api-key': request.headers['x-api-key'] } }).catch((error) => {
        if (error === notServed) return
        if (error instanceof SettleGridError && !started) {
          resolve(reply.code(error.statusCode).send({ error: error.message }))
        } else {
          if (reply.sent) request.log.error(error)
          reject(error)
        }
      })
    })`,
  },
  hono: {
    params: ['c', 'next'],
    body: `    const notServed = new Error('not served')
    let response/*: any*/
    try {
      return await sg.wrap(async () => {
        const early = c.finalized // middleware already set an answer: Hono drops what the handler returns
        let passedOn = false
        response = await handler(c, () => {
          passedOn = !c.finalized // it can set its answer first
          return next()
        })
        // An error, or the request was left to another route: don't charge.
        const status = Math.max(Number(response?.status) || 0, c.finalized ? c.res.status : 0)
        if (early || passedOn || c.error || !status || status >= 400) throw notServed
        return response
      }, options)({}, { headers: { 'x-api-key': c.req.header('x-api-key') } })
    } catch (error) {
      if (error === notServed) return response
      if (!(error instanceof SettleGridError)) throw error
      return c.json({ error: error.message }, error.statusCode)
    }`,
  },
}

/**
 * Extract the literal path string from a path argument node.
 * Returns null if the argument isn't a string literal (dynamic paths
 * like template strings or identifiers fall back to '/' in the caller,
 * except where it can't tell a path from something else).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractLiteralPath(arg: any): string | null {
  if (!arg) return null
  if (arg.type === 'Literal' && typeof arg.value === 'string') return arg.value
  if (arg.type === 'StringLiteral' && typeof arg.value === 'string')
    return arg.value
  return null
}

/** `get` in `app.get(…)` or `app['get'](…)`. */
function methodName({ property, computed }: MemberExpression): string | undefined {
  if (property.type === 'StringLiteral') return property.value
  return property.type === 'Identifier' && !computed ? property.name : undefined
}

/** `handler` in `handler as RequestHandler`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function withoutCast(node: any): any {
  return /^TS.*(Expression|Assertion)$/.test(node?.type) ? withoutCast(node.expression) : node
}

/** Whether `node` is an object that shows all its keys, and none is `websocket`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function hasOnlyHttpOptions(node: any): boolean {
  const properties: Array<{ key?: { name?: string; value?: unknown }; computed?: boolean }> | undefined = node.properties
  return Boolean(properties?.every(({ key, computed }) => key && !computed && (key.name ?? key.value) !== 'websocket'))
}

/**
 * Transform a REST-framework file (express/hono/fastify/koa) by replacing
 * every route handler with `billed(handler, { method: '<verb>:<path>' })`.
 *
 * Supports both route-registration forms:
 *   - Direct: `app.get('/x', handler)` (two+ args, path first)
 *   - Chain:  `app.route('/x').get(handler)` (Express: path walked up
 *             from the enclosing `.route()` call)
 *
 * Only wraps when the file shows that the call is made on a web router (see
 * `findMethodCalls`) and the handler position holds something that plausibly
 * evaluates to a function, so `cache.get(key, fallback)` / `list.get(idx)` /
 * `app.get('/health')` (no handler) are NOT misidentified as routes. A call that
 * looks like a route on something the file doesn't show is reported, not wrapped,
 * and so is a route whose handler can't be told.
 * Files with no route registrations are returned unchanged.
 */
export const addRestTransform: Codemod = (source, ctx) => monetize(source, ctx, (j, root) => billRoutes(j, root, source, ctx))

function billRoutes(j: JSCodeshift, root: Collection, source: string, ctx: CodemodContext): BilledHelper[] | undefined {
  // Candidate calls: anything matching `<expr>.<verb>(...)` with at least
  // one arg. Handler/arity-splitting happens below so we can distinguish
  // chain form from direct form and reject non-function handler args.
  // `app?.get(…)` is an OptionalCallExpression, which is a kind of CallExpression here.
  const routeCalls = root.find(j.CallExpression).filter((p) => {
    const callee = withoutCast(p.node.callee)
    if (!/^(Optional)?MemberExpression$/.test(callee?.type)) return false
    if (!REST_METHODS.has(methodName(callee as MemberExpression) ?? '')) return false
    const args = p.node.arguments
    return Array.isArray(args) && args.length >= 1
  })

  const calls = findMethodCalls(root.get().node)
  const notConverted: string[] = []

  const routes: Array<{ framework: Converted; bill: (helper: string) => void }> = []

  routeCalls.forEach((p) => {
    const args = p.node.arguments
    const callee = withoutCast(p.node.callee) as MemberExpression
    const verb = methodName(callee)
    const { router, routePath, functions = [] } = calls.get(p.node) ?? {}
    const handler = args[args.length - 1]
    if (isAlreadySgWrap(withoutCast(handler))) return

    // Chain form: `app.route('/x').get(..., handler)`, Express only. Direct
    // form: `app.<verb>('/x', ..., handler)`. In both, the handler is the last
    // arg, and anything between it and the path is middleware or options.
    const isChain = Boolean(routePath) && (!router || router === 'express') && extractLiteralPath(args[0]) === null
    // Koa: `router.get('name', '/x', handler)`. The name can look like a path,
    // but nothing else takes a string or pattern second. A second arg from
    // another file is taken for middleware if the first looks like a path.
    const second = extractLiteralPath(args[1])
    const isNamed = !isChain && args.length > 2 && (second !== null || (router === 'koa' && functions[1] === false))
    const literalPath = isChain ? extractLiteralPath(routePath) : isNamed ? second : extractLiteralPath(args[0])
    const isUnclear = router === 'koa' && !isNamed && args.length > 2 && !functions[1] && !literalPath?.startsWith('/')

    // An object or a string in the handler's place is not a handler. Fastify's
    // `app.get('/x', options)` has the handler inside `options`, so there a
    // second arg from elsewhere, which can be either, is not enough.
    const canBeOptions = router === 'fastify' && args.length === 2
    // `@fastify/websocket` calls the handler with a socket, not with a reply. So the call itself has to show every option.
    const isSocket = router === 'fastify' && args.length > 2 && !hasOnlyHttpOptions(args[1])
    // Express calls a function with four parameters only after an error, so the route's own handler comes before it.
    const isErrorHandler = router === 'express' && (functions[args.length - 1] || { params: [] }).params.length > 3
    const isHandler = functions[args.length - 1] ?? (looksLikeFunction(withoutCast(handler)) && !canBeOptions)

    if (!router || router === 'mcp' || router === 'koa' || !isHandler || isUnclear || isSocket || isErrorHandler || (args.length === 1 && !isChain)) {
      // On a router, `app.get('setting')` is no route, any other call can be one.
      // On something the file doesn't show, only a path with a function is
      // reported: `list.get(index)` and `cache.get(KEY, load)` are everywhere.
      const looksLikeRoute = router
        ? args.length > 1 || isChain || isHandler
        : router === undefined && isHandler && literalPath?.startsWith('/') && (args.length > 1 || isChain)
      // `monetize` parses the file without its `#!` line.
      const line = (p.node.loc?.start.line ?? 0) + (source.startsWith('#!') ? 1 : 0)
      if (looksLikeRoute) notConverted.push(`${verb} ${(!isUnclear && literalPath) || '(path not found)'} (line ${line})`)
      return
    }

    const methodKey = `${verb}:${literalPath ?? '/'}`

    routes.push({ framework: router, bill: (helper) => (args[args.length - 1] = buildBilledCall(j, handler, methodKey, helper)) })
  })

  if (notConverted.length > 0) {
    ctx.onSkip?.(`these look like routes but are not converted: ${notConverted.join(', ')}`)
  }

  if (routes.length === 0) return undefined
  const used = [...new Set(routes.map((route) => route.framework))]
  const nameFor = (framework: string) => used.length === 1 ? 'billed' : `billed${framework[0].toUpperCase()}${framework.slice(1)}`
  for (const { framework, bill } of routes) bill(nameFor(framework))
  return used.map((framework) => ({
    name: nameFor(framework),
    comment: `Checks the caller's API key (x-api-key header), runs the route, then charges the key. For a free route, remove ${nameFor(framework)}().`,
    ...HELPERS[framework],
  }))
}
