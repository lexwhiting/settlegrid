import type { Collection, JSCodeshift } from 'jscodeshift'
import { billedHelper, buildBilledCall, monetize } from './billing.js'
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

/** The framework a package belongs to: `koa` for `@koa/router`, for example. */
export function restFrameworkOf(packageName: string): RestFramework | undefined {
  return (['fastify', 'hono', 'koa', 'express'] as const).find((framework) =>
    new RegExp(`^@?${framework}(?:$|[/-])`).test(packageName),
  )
}

/** How each framework calls a handler, and how a refused call is answered. */
const HELPERS: Record<RestFramework, { params: string[]; body: string }> = {
  express: {
    params: ['req', 'res', 'next'],
    body: `    let passedOn = false
    try {
      await sg.wrap(async () => {
        await handler(req, res, (...args/*: unknown[]*/) => {
          passedOn = true
          next(...args)
        })
        // The handler failed, or left the request to another route: don't charge.
        if (passedOn) throw new Error('passed on')
      }, options)({}, { headers: req.headers })
    } catch (error) {
      if (passedOn) return
      if (res.headersSent || !(error instanceof SettleGridError)) next(error)
      else res.status(error.statusCode).json({ error: error.message })
    }`,
  },
  fastify: {
    params: ['request', 'reply'],
    body: `    try {
      const result = await sg.wrap(() => handler(request, reply), options)({}, { headers: request.headers })
      return result === undefined ? reply : result
    } catch (error) {
      if (!(error instanceof SettleGridError)) throw error
      return reply.code(error.statusCode).send({ error: error.message })
    }`,
  },
  hono: {
    params: ['c', 'next'],
    body: `    try {
      return await sg.wrap(() => handler(c, next), options)({}, { headers: c.req.header() })
    } catch (error) {
      if (!(error instanceof SettleGridError)) throw error
      return c.json({ error: error.message }, error.statusCode)
    }`,
  },
  koa: {
    params: ['ctx', 'next'],
    body: `    try {
      await sg.wrap(() => handler(ctx, next), options)({}, { headers: ctx.headers })
    } catch (error) {
      if (!(error instanceof SettleGridError)) throw error
      ctx.status = error.statusCode
      ctx.body = { error: error.message }
    }`,
  },
}

/** The framework a file imports or requires, if it does. */
function importedFramework(j: JSCodeshift, root: Collection): RestFramework | undefined {
  const names = [
    ...root.find(j.ImportDeclaration).nodes().map((node) => node.source.value),
    ...root
      .find(j.CallExpression, { callee: { name: 'require' } })
      .nodes()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((node) => (node.arguments[0] as any)?.value),
  ]
  for (const name of names) {
    const framework = typeof name === 'string' ? restFrameworkOf(name) : undefined
    if (framework) return framework
  }
  return undefined
}

const ROUTER_NAME = /express|fastify|hono|koa|router|server|^app$|App$|^instance$/i

/** Calls that return the router they are made on, or part of it. */
const CHAINABLE = new Set([...REST_METHODS, 'options', 'route', 'use', 'basePath', 'withTypeProvider'])

/**
 * Whether routes are registered on `node`: `app`, `this.app`, `app.route('/x')`.
 * A variable is recognised by what it is set to (`express()`, `new Hono()`) or
 * by its name, and a parameter or an import by its name. So `axios.post(url, body)`
 * and `cache.get(key, fallback)` are not routes.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isRouter(j: JSCodeshift, root: Collection, node: any): boolean {
  if (node?.type === 'CallExpression' || node?.type === 'NewExpression') {
    const { callee } = node
    if (callee.type === 'Identifier' && callee.name === 'require') {
      return Boolean(restFrameworkOf(String(node.arguments[0]?.value)))
    }
    if (callee.type === 'MemberExpression' && CHAINABLE.has(callee.property.name)) {
      return isRouter(j, root, callee.object)
    }
    return callee.type === 'Identifier' ? ROUTER_NAME.test(callee.name) : isRouter(j, root, callee)
  }
  if (node?.type === 'MemberExpression') return ROUTER_NAME.test(node.property.name ?? '')
  if (node?.type !== 'Identifier') return false
  if (ROUTER_NAME.test(node.name)) return true
  const [declared] = root.find(j.VariableDeclarator, { id: { name: node.name } }).nodes()
  const init = declared?.init
  return (
    (init?.type === 'CallExpression' || init?.type === 'NewExpression') && isRouter(j, root, init)
  )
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
    let changed = false
    root.find(j.CallExpression).forEach((p) => {
      const { callee, arguments: args } = p.node
      if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier') return
      const verb = callee.property.name
      if (!REST_METHODS.has(verb) || args.length < 1) return
      if (!isRouter(j, root, callee.object)) return

      // Chain form — must have a `.route(…)` ancestor, otherwise this call is
      // almost certainly not a route registration (`app.get('trust proxy')`).
      // Direct form: `app.<verb>('/x', ..., handler)`. Path is arg[0], handler is
      // the last arg (anything in between is middleware).
      const routeCall = args.length === 1 ? findRouteCallInChain(callee.object) : p.node
      if (!routeCall) return
      const path = extractLiteralPath(routeCall.arguments?.[0]) ?? '/'

      const handler = args[args.length - 1]
      if (!looksLikeFunction(handler)) return
      args[args.length - 1] = buildBilledCall(j, handler, `${verb}:${path}`)
      changed = true
    })

    const { params, body } = HELPERS[importedFramework(j, root) ?? ctx.framework ?? 'express']
    return {
      changed,
      helper: billedHelper(
        ctx.filename,
        "Checks the caller's API key (x-api-key header), runs the route, then charges the key. For a free route, remove billed().",
        params,
        body,
      ),
    }
  })
