import jscodeshift from 'jscodeshift'
import {
  buildSettlegridInitStatement,
  buildSgWrapCall,
  ensureSettlegridImport,
  hasSettlegridInit,
  isAlreadySgWrap,
  looksLikeFunction,
} from './shared.js'
import { findRouters } from './routers.js'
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
 * Transform a REST-framework file (express/hono/fastify/koa) by wrapping
 * every route handler argument in `sg.wrap(handler, { method: '<verb>:<path>' })`.
 *
 * Supports both route-registration forms:
 *   - Direct: `app.get('/x', handler)` (two+ args, path first)
 *   - Chain:  `app.route('/x').get(handler)` (one arg, path walked
 *             up from the enclosing `.route()` call)
 *
 * Only wraps when the file shows that the call is made on a web router (see
 * `findRouters`) and the handler position holds something that plausibly
 * evaluates to a function, so `cache.get(key, fallback)` / `list.get(idx)` /
 * `app.get('/health')` (no handler) are NOT misidentified as routes. A call that
 * looks like a route on something the file doesn't show is reported, not wrapped.
 *
 * Adds the settlegrid import at top and `settlegrid.init(...)` before
 * the first route registration — functional invariant: `const sg = …`
 * must precede every inline `sg.wrap(…)` or module load hits a TDZ
 * ReferenceError. If a function registers one, it goes right after the imports at
 * the top instead, before anything that could call the function. Files with no route registrations are returned
 * unchanged.
 */
export const addRestTransform: Codemod = (source, ctx) => {
  const j = jscodeshift.withParser('tsx')
  let root
  try {
    root = j(source)
  } catch {
    return source
  }

  // Candidate calls: anything matching `<expr>.<verb>(...)` with at least
  // one arg. Handler/arity-splitting happens below so we can distinguish
  // chain form from direct form and reject non-function handler args.
  const routeCalls = root.find(j.CallExpression).filter((p) => {
    const callee = p.node.callee
    if (!callee || callee.type !== 'MemberExpression') return false
    if (!callee.property || callee.property.type !== 'Identifier') return false
    if (!REST_METHODS.has(callee.property.name)) return false
    const args = p.node.arguments
    return Array.isArray(args) && args.length >= 1
  })

  if (routeCalls.length === 0) return source

  const routers = findRouters(root.get().node)
  const unconfirmed: string[] = []

  let modified = false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wrapped: any[] = []

  if (ensureSettlegridImport(j, root)) modified = true

  routeCalls.forEach((p) => {
    const args = p.node.arguments
    if (!Array.isArray(args) || args.length < 1) return
    const callee = p.node.callee
    if (!callee || callee.type !== 'MemberExpression') return
    const property = callee.property
    if (!property || property.type !== 'Identifier') return

    let literalPath: string | null
    let handlerIndex: number

    if (args.length === 1) {
      // Chain form — must have a `.route(…)` ancestor, otherwise this
      // call is almost certainly not a route registration (could be
      // Immutable.List.get(idx), Map.get(key), a custom DSL, etc.).
      // Skipping is strictly safer than speculatively wrapping a
      // non-function single arg.
      const routeCall = findRouteCallInChain(callee.object)
      if (!routeCall) return
      const pathArg = Array.isArray(routeCall.arguments)
        ? routeCall.arguments[0]
        : null
      literalPath = extractLiteralPath(pathArg)
      handlerIndex = 0
    } else {
      // Direct form: `app.<verb>('/x', ..., handler)`. Path is arg[0],
      // handler is the last arg (anything in between is middleware).
      literalPath = extractLiteralPath(args[0])
      handlerIndex = args.length - 1
    }

    const handler = args[handlerIndex]
    if (isAlreadySgWrap(handler)) return
    // Don't wrap literal / object / primitive args that happen to land
    // in the handler slot (defensive against the method-name collisions
    // noted above).
    if (!looksLikeFunction(handler)) return

    const router = routers.get(p.node)
    if (!router) {
      if (router === undefined && literalPath?.startsWith('/')) {
        unconfirmed.push(`${property.name} ${literalPath} (line ${p.node.loc?.start.line})`)
      }
      return
    }

    const methodKey = `${property.name}:${literalPath ?? '/'}`

    args[handlerIndex] = buildSgWrapCall(j, handler, methodKey)
    wrapped.push(p)
    modified = true
  })

  if (unconfirmed.length > 0) {
    ctx.onSkip?.(`can't confirm that these are routes, so they are not converted: ${unconfirmed.join(', ')}`)
  }

  // If we only inserted the import but didn't actually wrap any handler
  // (e.g. every route's handler was non-function), bail out so the
  // file isn't touched at all — a bare import with no init or wrap
  // would be dead weight in the target repo.
  if (wrapped.length === 0) return source

  if (!hasSettlegridInit(j, root)) {
    // `const sg = …` must precede every inline `sg.wrap(…)`, at the top level.
    // See the P2.3 spec-diff commit for why the spec's literal "before
    // app.listen" placement is unsafe here.
    const { body } = root.get().node.program
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const afterImports = body.findIndex((statement: any) => statement.type !== 'ImportDeclaration')
    const positions = wrapped.map((path) => {
      let top = path
      for (; top.parent.node.type !== 'Program' || /Function/.test(top.node.type); top = top.parent) {
        // A function can be called before the statement it is in.
        if (/Function|Method/.test(top.node.type)) return afterImports
      }
      return body.indexOf(top.node)
    })
    body.splice(Math.min(...positions), 0, buildSettlegridInitStatement(j, ctx.toolSlug))
    modified = true
  }

  if (!modified) return source
  return root.toSource({ quote: 'single' })
}
