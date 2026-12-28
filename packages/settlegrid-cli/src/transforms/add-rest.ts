import jscodeshift from 'jscodeshift'
import type { MemberExpression } from 'jscodeshift'
import {
  buildSettlegridInitStatement,
  buildSgWrapCall,
  ensureSettlegridImport,
  hasSettlegridInit,
  isAlreadySgWrap,
  looksLikeFunction,
} from './shared.js'
import { findMethodCalls } from './routers.js'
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

/**
 * Transform a REST-framework file (express/hono/fastify/koa) by wrapping
 * every route handler argument in `sg.wrap(handler, { method: '<verb>:<path>' })`.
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
  // `app?.get(…)` is an OptionalCallExpression, which is a kind of CallExpression here.
  const routeCalls = root.find(j.CallExpression).filter((p) => {
    const callee = withoutCast(p.node.callee)
    if (!/^(Optional)?MemberExpression$/.test(callee?.type)) return false
    if (!REST_METHODS.has(methodName(callee as MemberExpression) ?? '')) return false
    const args = p.node.arguments
    return Array.isArray(args) && args.length >= 1
  })

  if (routeCalls.length === 0) return source

  const calls = findMethodCalls(root.get().node)
  const notConverted: string[] = []

  let modified = false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wrapped: any[] = []

  if (ensureSettlegridImport(j, root)) modified = true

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
    const isHandler = functions[args.length - 1] ?? (looksLikeFunction(withoutCast(handler)) && !canBeOptions)

    if (!router || !isHandler || isUnclear || (args.length === 1 && !isChain)) {
      // On a router, `app.get('setting')` is no route, any other call can be one.
      // On something the file doesn't show, only a path with a function is
      // reported: `list.get(index)` and `cache.get(KEY, load)` are everywhere.
      const looksLikeRoute = router
        ? args.length > 1 || isChain || isHandler
        : router === undefined && isHandler && literalPath?.startsWith('/') && (args.length > 1 || isChain)
      if (looksLikeRoute) notConverted.push(`${verb} ${(!isUnclear && literalPath) || '(path not found)'} (line ${p.node.loc?.start.line})`)
      return
    }

    const methodKey = `${verb}:${literalPath ?? '/'}`

    args[args.length - 1] = buildSgWrapCall(j, handler, methodKey)
    wrapped.push(p)
    modified = true
  })

  if (notConverted.length > 0) {
    ctx.onSkip?.(`these look like routes but are not converted: ${notConverted.join(', ')}`)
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
