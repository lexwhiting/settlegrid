import type { MemberExpression } from 'jscodeshift'
import { buildBilledCall, monetize } from './billing.js'
import { findMethodCalls, type RestFramework } from './routers.js'
import { looksLikeFunction } from './shared.js'
import type { Codemod } from './runner.js'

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

/** How each framework calls a handler, and how a refused call is answered. */
const HELPERS: Record<RestFramework, { params: string[]; body: string }> = {
  express: {
    params: ['req', 'res', 'next'],
    body: `    let served/*: boolean | undefined*/
    try {
      // The call is over when the response is, not when the handler returns: it may still wait for a callback.
      await sg.wrap(() => new Promise/*:: <void>*/((resolve, reject) => {
        const end = (ok/*: boolean*/) => {
          served = served ?? ok
          if (served) resolve()
          else reject(new Error('not served'))
        }
        const passOn = (...args/*: unknown[]*/) => {
          // The handler failed, or left the request to another route: don't charge.
          end(!args[0] && res.headersSent)
          next(...args)
        }
        res.on('finish', () => end(true)).on('close', () => end(res.headersSent))
        new Promise((done) => done(handler(req, res, passOn)))
          .catch((error) => passOn(error || new Error('Rejected promise')))
      }), options)({}, { headers: req.headers })
    } catch (error) {
      if (served === false) return
      if (res.headersSent || !(error instanceof SettleGridError)) next(error)
      else res.status(error.statusCode).json({ error: error.message })
    }`,
  },
  fastify: {
    params: ['this', 'request', 'reply'],
    body: `    let failed = false
    const send = reply.send
    reply.send = (payload/*: unknown*/) => {
      failed = failed || payload instanceof Error
      return send.call(reply, payload)
    }
    try {
      return await sg.wrap(async () => {
        const returned = handler.call(this, request, reply)
        const result = await returned
        if (result instanceof Error) throw result
        if (returned === undefined) {
          // The handler replies from a callback: wait for that.
          await reply
          failed = failed || !(reply.sent || reply.raw.headersSent)
        }
        // An error was sent, or nothing at all: don't charge.
        if (failed) throw new Error('not served')
        return result
      }, options)({}, { headers: request.headers })
    } catch (error) {
      if (failed) return
      if (!(error instanceof SettleGridError)) throw error
      return reply.code(error.statusCode).send({ error: error.message })
    }`,
  },
  hono: {
    params: ['c', 'next'],
    body: `    let passedOn/*: Error | undefined*/
    try {
      return await sg.wrap(async () => {
        const response = await handler(c, () => {
          passedOn = new Error('passed on')
          return next()
        })
        // The request was left to another route: don't charge.
        if (passedOn) throw passedOn
        return response
      }, options)({}, { headers: c.req.header() })
    } catch (error) {
      if (passedOn && error === passedOn) return
      if (!(error instanceof SettleGridError)) throw error
      return c.json({ error: error.message }, error.statusCode)
    }`,
  },
  koa: {
    params: ['ctx', 'next'],
    body: `    let passedOn/*: Error | undefined*/
    try {
      await sg.wrap(async () => {
        await handler(ctx, () => {
          if (ctx.body == null) passedOn = new Error('passed on')
          return next()
        })
        // The request was left to another route: don't charge.
        if (passedOn) throw passedOn
      }, options)({}, { headers: ctx.headers })
    } catch (error) {
      if (passedOn && error === passedOn) return
      if (!(error instanceof SettleGridError)) throw error
      ctx.status = error.statusCode
      ctx.body = { error: error.message }
    }`,
  },
}

/**
 * Extract the literal path string from a path argument node.
 * Returns null if the argument isn't a string literal (dynamic paths
 * like template strings or identifiers fall back to '/' in the caller).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractLiteralPath(arg: any): string | null {
  if (!arg) return null
  if (arg.type === 'Literal' && typeof arg.value === 'string') return arg.value
  if (arg.type === 'StringLiteral' && typeof arg.value === 'string')
    return arg.value
  return null
}

/**
 * For chain-form calls like `app.route('/users').get(handler)`, walk
 * up the callee chain looking for a `.route()` call. Returns the
 * CallExpression node of the route call itself (or null if the chain
 * doesn't contain one). Callers can then extract the path and — more
 * importantly — confirm a chain's `.get(handler)` actually belongs to
 * a route chain, not to an unrelated object like an Immutable.List
 * that also has a `.get(index)` method.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function findRouteCallInChain(calleeObject: any): any {
  let node = calleeObject
  const isMember = (callee: { type: string }) => /^(Optional)?MemberExpression$/.test(callee.type)
  while (node && /^(Optional)?CallExpression$/.test(node.type)) {
    const cal = node.callee
    if (
      cal &&
      isMember(cal) &&
      cal.property &&
      cal.property.type === 'Identifier' &&
      cal.property.name === 'route'
    ) {
      return node
    }
    // Keep walking up the chain.
    if (cal && isMember(cal)) {
      node = cal.object
    } else {
      break
    }
  }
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
export const addRestTransform: Codemod = (source, ctx) =>
  monetize(source, ctx, (j, root) => {
    const calls = findMethodCalls(root.get().node)
    const notConverted: string[] = []
    const routes: Array<{ framework: RestFramework; bill: (helper: string) => void }> = []
    root.find(j.CallExpression).forEach((p) => {
      const args = p.node.arguments
      // `app?.get(…)` is an OptionalCallExpression, which is a kind of CallExpression here.
      if (args.length < 1 || !/^(Optional)?MemberExpression$/.test(p.node.callee.type)) return
      const callee = p.node.callee as MemberExpression
      const verb = methodName(callee)
      if (!REST_METHODS.has(verb ?? '')) return
      const { router, handler: isFunction } = calls.get(p.node) ?? {}
      const handler = args[args.length - 1]

      // Chain form: `app.route('/x').get(..., handler)`, as in Express. Direct
      // form: `app.<verb>('/x', ..., handler)`. In both, the handler is the last
      // arg, and anything between it and the path is middleware or options.
      const inChain = !router || router === 'express' ? findRouteCallInChain(callee.object) : null
      // Hono's `app.route('/x', other)` and Fastify's `app.route({ … })` return the app.
      const isChain = inChain?.arguments.length === 1 && inChain.arguments[0].type !== 'ObjectExpression'
      let literalPath = extractLiteralPath(isChain ? inChain.arguments[0] : args[0])
      if (!isChain && args.length > 2 && !literalPath?.startsWith('/')) {
        // Koa: `router.get('name', '/x', handler)`
        const second = extractLiteralPath(args[1])
        if (router === 'koa' || second?.startsWith('/')) literalPath = second
      }

      // An object or a string in the handler's place is not a handler. Fastify's
      // `app.get('/x', options)` has the handler inside `options`, so there a
      // second arg from elsewhere, which can be either, is not enough.
      const canBeOptions = router === 'fastify' && args.length === 2
      const isHandler = isFunction ?? (looksLikeFunction(withoutCast(handler)) && !canBeOptions)

      if (!router || !isHandler || (args.length === 1 && !isChain)) {
        // On a router, `app.get('setting')` is no route, any other call can be one.
        // On something the file doesn't show, only a path with a function is
        // reported: `list.get(index)` and `cache.get(KEY, load)` are everywhere.
        const looksLikeRoute = router
          ? args.length > 1 || isChain || isHandler
          : router === undefined && isHandler && literalPath?.startsWith('/') && (args.length > 1 || isChain)
        // `monetize` parses the file without its `#!` line.
        const line = (p.node.loc?.start.line ?? 0) + (source.startsWith('#!') ? 1 : 0)
        if (looksLikeRoute) notConverted.push(`${verb} ${literalPath ?? '(path not found)'} (line ${line})`)
        return
      }

      routes.push({
        framework: router,
        bill: (helper) => (args[args.length - 1] = buildBilledCall(j, handler, `${verb}:${literalPath ?? '/'}`, helper)),
      })
    })

    if (notConverted.length > 0) {
      ctx.onSkip?.(`these look like routes but are not converted: ${notConverted.join(', ')}`)
    }

    const used = [...new Set(routes.map((route) => route.framework))]
    const nameFor = (framework: string) =>
      used.length === 1 ? 'billed' : `billed${framework[0].toUpperCase()}${framework.slice(1)}`
    for (const { framework, bill } of routes) bill(nameFor(framework))
    return used.map((framework) => ({
      name: nameFor(framework),
      comment: `Checks the caller's API key (x-api-key header), runs the route, then charges the key. For a free route, remove ${nameFor(framework)}().`,
      ...HELPERS[framework],
    }))
  })
