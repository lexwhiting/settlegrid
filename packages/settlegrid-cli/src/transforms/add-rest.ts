import jscodeshift from 'jscodeshift'
import type { ASTPath, Collection, JSCodeshift } from 'jscodeshift'
import { buildBilledCall, monetize } from './billing.js'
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

export type RestFramework = 'express' | 'fastify' | 'hono' | 'koa'

/** The frameworks that packages belong to: `koa` for `@koa/router`, for example. */
export function restFrameworksOf(packageNames: string[]): RestFramework[] {
  return (['express', 'fastify', 'hono', 'koa'] as const).filter((framework) =>
    packageNames.some((name) => new RegExp(`^@?${framework}(?:$|[/-])`).test(name)),
  )
}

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

/** The frameworks a file imports or requires. */
function importedFrameworks(j: JSCodeshift, root: Collection): RestFramework[] {
  const names = root.find(j.ImportDeclaration).nodes().map((node) => node.source.value)
  const requires = root.find(j.CallExpression, { callee: { name: 'require' } }).nodes()
  names.push(...requires.map((node: AnyNode) => node.arguments[0]?.value))
  return restFrameworksOf(names.map(String))
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyNode = any

/** The innermost import, variable, function or parameter called `name` where `path` is. */
function declarationOf(path: ASTPath, name: string): ASTPath | undefined {
  const around: AnyNode[] = []
  for (let p = path; p; p = p.parent) around.push(p.node)
  let found: { declared: ASTPath; depth: number } | undefined
  for (let declared of path.scope?.lookup(name)?.getBindings()[name] ?? []) {
    while (!/^(Import|Variable|Function|Class)Declarat|Function|Program/.test(declared.node.type)) declared = declared.parent
    let block = declared.node.id?.name === name ? declared.parent : declared
    while (!/Function|Program|BlockStatement|^For/.test(block.node.type)) block = block.parent
    const depth = around.indexOf(block.node)
    if (depth >= 0 && depth < (found?.depth ?? Infinity)) found = { declared, depth }
  }
  return found?.declared
}

const ROUTER_NAME = /^(app|instance|router|server|[Ee]xpress|[Ff]astify|[Hh]ono|[Kk]oa)$|(App|Router)$/

/** The package or export that creates a router: `express`, `@koa/router`, `OpenAPIHono`. */
const CREATES_ROUTER = /(^|[/-])(default|express|fastify|hono|koa|router)$|Hono$/i

/** Calls that return the router they are made on, or part of it. */
const CHAINABLE = new Set(['options', 'route', 'use', 'basePath', 'withTypeProvider'])

/** What a package's export `name`, or its default export, creates: see `routerOf`. */
function fromPackage(source: string, name = source): RestFramework | null | undefined {
  const framework = restFrameworksOf([source])[0]
  if (framework) return CREATES_ROUTER.test(name) ? framework : null
  // `./app.js`, `~/app` and `@/app` are the project's own files.
  return /^([.~#]|@\/)/.test(source) ? undefined : null
}

/**
 * What `node` is, as far as the file shows it: the framework of a router, `'router'`
 * if only a name says that it is one, `null` for anything else, and `undefined` if
 * it can't be told. A variable is followed to what it is set to, so `const api = app`
 * is a router and `const server = new Map()` is not. A name only counts for what is
 * set elsewhere, such as a parameter.
 */
function routerOf(path: ASTPath, node: AnyNode, depth = 0): RestFramework | 'router' | null | undefined {
  const byName = (name: string) => (ROUTER_NAME.test(name) ? 'router' : undefined)
  if (depth > 50) return undefined
  // `express() as Express`, `await Fastify()`
  if (/^(TS.*(Expression|Assertion)|AwaitExpression)$/.test(node?.type)) {
    return routerOf(path, node.expression ?? node.argument, depth + 1)
  }
  if (node?.type === 'CallExpression' || node?.type === 'NewExpression') {
    const { callee, arguments: args } = node
    if (callee.name === 'require') return fromPackage(String(args[0]?.value))
    if (callee.type !== 'MemberExpression') return routerOf(path, callee, depth + 1)
    // `app.get('/x', handler)` returns the router, `app.get('setting')` does not.
    const method = callee.property.name
    const isRoute = REST_METHODS.has(method) && (args.length > 1 || findRouteCallInChain(callee.object))
    if (!isRoute && !CHAINABLE.has(method) && !CREATES_ROUTER.test(method)) return byName(method) ?? null
    return routerOf(path, callee.object, depth + 1)
  }
  if (node?.type === 'MemberExpression') return byName(node.property.name)
  if (node?.type !== 'Identifier') return /^(Conditional|Logical)/.test(node?.type) ? undefined : null

  const declared = declarationOf(path, node.name)
  // Not declared: a global, such as `Map`.
  if (!declared) return byName(node.name) ?? null
  const { type, source, specifiers, id, init }: AnyNode = declared.node
  if (type === 'ImportDeclaration') {
    const { imported } = specifiers.find((specifier: AnyNode) => specifier.local?.name === node.name) ?? {}
    const created = fromPackage(source.value, imported?.name)
    // `import { app } from '@acme/web'` can still be a router, `const server = axios` is not.
    return created || byName(node.name) || (depth > 0 ? created : undefined)
  }
  if (type === 'VariableDeclarator' && id.type === 'Identifier') {
    const left = { type: 'Identifier' as const, name: node.name }
    const value = init ?? jscodeshift(declared.scope.path).find(jscodeshift.AssignmentExpression, { left }).nodes()[0]?.right
    const router = value && routerOf(declared, value, depth + 1)
    if (router !== undefined) return router
  } else if (type === 'VariableDeclarator' && init?.callee?.name === 'require') {
    // `const { Router } = require('express')`
    const key = id.properties?.find((property: AnyNode) => property.value?.name === node.name)?.key?.name
    return fromPackage(String(init.arguments[0]?.value), key) || byName(node.name)
  }
  return byName(node.name)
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
  while (node && node.type === 'CallExpression') {
    const cal = node.callee
    if (
      cal &&
      cal.type === 'MemberExpression' &&
      cal.property &&
      cal.property.type === 'Identifier' &&
      cal.property.name === 'route'
    ) {
      return node
    }
    // Keep walking up the chain.
    if (cal && cal.type === 'MemberExpression') {
      node = cal.object
    } else {
      break
    }
  }
  return null
}

/**
 * Transform a REST-framework file (express/hono/fastify/koa) by replacing
 * every route handler with `billed(handler, { method: '<verb>:<path>' })`.
 *
 * Supports both route-registration forms:
 *   - Direct: `app.get('/x', handler)` (two+ args, path first)
 *   - Chain:  `app.route('/x').get(handler)` (one arg, path walked
 *             up from the enclosing `.route()` call)
 *
 * Only wraps when the call is made on a router and the handler position holds
 * something that plausibly evaluates to a function, so `someMap.get(key)` /
 * `list.get(idx)` / `app.get('/health')` (no handler) are NOT misidentified as
 * routes. Files with no route registrations are returned unchanged.
 */
export const addRestTransform: Codemod = (source, ctx) =>
  monetize(source, ctx, (j, root) => {
    const known = [...new Set([...importedFrameworks(j, root), ...(ctx.frameworks ?? [])])]
    const routes: Array<{ framework: RestFramework; bill: (helper: string) => void }> = []
    root.find(j.CallExpression).forEach((p) => {
      const { callee, arguments: args } = p.node
      if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier') return
      const verb = callee.property.name
      if (!REST_METHODS.has(verb) || args.length < 1) return
      const router = routerOf(p, callee.object)
      if (!router) return

      // Chain form — must have a `.route(…)` ancestor, otherwise this call is
      // almost certainly not a route registration (`app.get('trust proxy')`).
      // Direct form: `app.<verb>('/x', ..., handler)`. Path is arg[0], handler is
      // the last arg (anything in between is middleware).
      const routeCall = args.length === 1 ? findRouteCallInChain(callee.object) : p.node
      if (!routeCall) return
      const path = extractLiteralPath(routeCall.arguments?.[0]) ?? '/'

      const handler = args[args.length - 1]
      if (!looksLikeFunction(handler)) return
      const framework = router !== 'router' ? router : known.length === 1 ? known[0] : undefined
      if (!framework) {
        // Each framework calls its handlers in its own way, so a guess could break the route.
        throw new Error(`can't tell which framework the route ${verb}:${path} belongs to`)
      }
      routes.push({
        framework,
        bill: (helper) => (args[args.length - 1] = buildBilledCall(j, handler, `${verb}:${path}`, helper)),
      })
    })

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
