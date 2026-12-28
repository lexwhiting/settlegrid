import jscodeshift from 'jscodeshift'
import type { ASTPath } from 'jscodeshift'
import {
  buildSettlegridInitStatement,
  buildSgWrapCall,
  ensureSettlegridImport,
  findEnclosingStatement,
  hasSettlegridInit,
  isAlreadySgWrap,
  looksLikeFunction,
} from './shared.js'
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
export function routerOf(path: ASTPath, node: AnyNode, depth = 0): RestFramework | 'router' | null | undefined {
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
 * Transform a REST-framework file (express/hono/fastify/koa) by wrapping
 * every route handler argument in `sg.wrap(handler, { method: '<verb>:<path>' })`.
 *
 * Supports both route-registration forms:
 *   - Direct: `app.get('/x', handler)` (two+ args, path first)
 *   - Chain:  `app.route('/x').get(handler)` (one arg, path walked
 *             up from the enclosing `.route()` call)
 *
 * Only wraps when the call is made on a router and the handler position holds
 * something that plausibly evaluates to a function, so `someMap.get(key)` /
 * `list.get(idx)` / `app.get('/health')` (no handler) are NOT misidentified as
 * routes.
 *
 * Adds the settlegrid import at top and `settlegrid.init(...)` before
 * the first route registration — functional invariant: `const sg = …`
 * must precede every inline `sg.wrap(…)` or module load hits a TDZ
 * ReferenceError. Files with no route registrations are returned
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
    return Array.isArray(args) && args.length >= 1 && Boolean(routerOf(p, callee.object))
  })

  if (routeCalls.length === 0) return source

  let modified = false
  let wrappedAny = false

  if (ensureSettlegridImport(j, root)) modified = true

  routeCalls.forEach((p) => {
    const args = p.node.arguments
    if (!Array.isArray(args) || args.length < 1) return
    const callee = p.node.callee
    if (!callee || callee.type !== 'MemberExpression') return
    const property = callee.property
    if (!property || property.type !== 'Identifier') return

    let pathStr: string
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
      pathStr = extractLiteralPath(pathArg) ?? '/'
      handlerIndex = 0
    } else {
      // Direct form: `app.<verb>('/x', ..., handler)`. Path is arg[0],
      // handler is the last arg (anything in between is middleware).
      pathStr = extractLiteralPath(args[0]) ?? '/'
      handlerIndex = args.length - 1
    }

    const handler = args[handlerIndex]
    if (isAlreadySgWrap(handler)) return
    // Don't wrap literal / object / primitive args that happen to land
    // in the handler slot (defensive against the method-name collisions
    // noted above).
    if (!looksLikeFunction(handler)) return

    const methodKey = `${property.name}:${pathStr}`

    args[handlerIndex] = buildSgWrapCall(j, handler, methodKey)
    wrappedAny = true
    modified = true
  })

  // If we only inserted the import but didn't actually wrap any handler
  // (e.g. every route's handler was non-function), bail out so the
  // file isn't touched at all — a bare import with no init or wrap
  // would be dead weight in the target repo.
  if (!wrappedAny) return source

  if (!hasSettlegridInit(j, root)) {
    // Insert init IMMEDIATELY BEFORE the first route registration so
    // `const sg = …` precedes every inline `sg.wrap(…)`. See the
    // P2.3 spec-diff commit for why the spec's literal "before
    // app.listen" placement is unsafe here.
    const firstRouteEnclosing = findEnclosingStatement(j, routeCalls.get(0))
    if (firstRouteEnclosing) {
      const initStmt = buildSettlegridInitStatement(j, ctx.toolSlug)
      j(firstRouteEnclosing).insertBefore(initStmt)
      modified = true
    }
  }

  if (!modified) return source
  return root.toSource({ quote: 'single' })
}
