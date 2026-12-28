/**
 * Finds the web routers in a file. `add-rest` changes a call such as
 * `app.get('/x', handler)` only if the file shows that `app` is one: a guess
 * would break code that happens to look the same (`cache.get(key, fallback)`).
 *
 * Babel's own scope analysis says which declaration a name belongs to, and
 * where else it is assigned.
 */
import babelTraverse, { type Binding, type NodePath } from '@babel/traverse'

// The package is CommonJS: Node's ES modules see the function as `default.default`.
const traverse = (babelTraverse as unknown as { default?: typeof babelTraverse }).default ?? babelTraverse

export type RestFramework = 'express' | 'fastify' | 'hono' | 'koa'

/** The framework of a router, `null` for something else, `undefined` if the file doesn't show it. */
export type RouterStatus = RestFramework | null | undefined

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Path = NodePath<any>

/** What a framework's package exports that creates a router, and the types of routers. */
const CREATORS = /^(express|[Ff]astify|Router|\w*Hono)$/
const TYPES = /^(Express|Application|I?Router|FastifyInstance|\w*Hono)$/
/** The packages whose default export creates one: `express`, `@koa/router`. */
const CREATOR_PACKAGE = /(^|[/-])(express|fastify|hono|koa|router)$/

/** Methods that return the router they are called on, or a part of it. */
const RETURNS_ROUTER = new Set([
  ...['addHook', 'basePath', 'decorate', 'disable', 'enable', 'engine', 'notFound', 'onError', 'options'],
  ...['param', 'prefix', 'register', 'route', 'use', 'withTypeProvider'],
])
/** These do too, except with one argument: `app.get('setting')` returns the setting. */
const ROUTE_OR_SETTING = new Set(['all', 'delete', 'get', 'head', 'patch', 'post', 'put', 'set'])

/** What an undeclared name is: JavaScript's own `Map`, or something the file doesn't show. */
function undeclared(name: string): RouterStatus {
  return name in globalThis ? null : undefined
}

/** The one status that all of `statuses` agree on. */
function agreed(statuses: RouterStatus[]): RouterStatus {
  return statuses.every((status) => status === statuses[0]) ? statuses[0] : undefined
}

/** `status`, or what the type says if the value itself doesn't show it. */
function orType(status: RouterStatus, type: RouterStatus): RouterStatus {
  return status === undefined ? type : status
}

/** The name in `a.name` or `a['name']`, or of a property. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function keyName(node: any): string | undefined {
  const key = node.property ?? node.key
  if (key.type === 'StringLiteral') return key.value
  return node.computed ? undefined : key.name
}

/** What an export of a package is. `name` is `default` for the default export, `*` for all of them. */
function exported(source: string, name: string | undefined, names: RegExp): RouterStatus {
  const framework = (['express', 'fastify', 'hono', 'koa'] as const).find((candidate) =>
    new RegExp(`^@?${candidate}(?:$|[/-])`).test(source),
  )
  if (framework && (name === 'default' || name === '*' ? CREATOR_PACKAGE.test(source) : names.test(name ?? ''))) return framework
  if (name === '*') return undefined
  // `./app.js`, `~/app` and `@/app` are the project's own files.
  return /^([.~#]|@\/)/.test(source) ? undefined : null
}

/** The package in `require('package')`. */
function required(path: Path): string | undefined {
  const { type, callee, arguments: args } = path.node ?? {}
  if (type !== 'CallExpression' || callee.name !== 'require' || path.scope.getBinding('require')) return undefined
  return args[0]?.type === 'StringLiteral' ? args[0].value : undefined
}

/** Babel marks `import type` as `unknown`, so `binding.kind` can't be used. */
const isImport = (binding: Binding) => /Import/.test(binding.path.node.type)

function importedAs(binding: Binding, names: RegExp): RouterStatus {
  const { node, parent } = binding.path as Path
  // `import express = require('express')`
  if (node.type === 'TSImportEqualsDeclaration') return exported(node.moduleReference.expression?.value ?? '.', 'default', names)
  const named = node.type === 'ImportSpecifier' ? (node.imported.name ?? node.imported.value) : 'default'
  const name = node.type === 'ImportNamespaceSpecifier' ? '*' : named
  return exported((parent as { source: { value: string } }).source.value, name, names)
}

/** Whether `path`, an expression, is a function or class that creates routers: `express`, `express.Router`. */
function creatorOf(path: Path, depth = 0): RouterStatus {
  const { node, scope } = path
  if (depth > 20) return undefined
  const source = required(path)
  if (source !== undefined) return exported(source, 'default', CREATORS)
  if (node.type === 'MemberExpression') {
    const owner = creatorOf(path.get('object') as Path, depth + 1)
    return owner && !/^default$|^express$|^[Ff]astify$|^Router$|Hono$/.test(keyName(node) ?? '') ? null : owner
  }
  if (node.type !== 'Identifier') return undefined
  const binding = scope.getBinding(node.name)
  if (!binding) return undeclared(node.name)
  if (isImport(binding)) return importedAs(binding, CREATORS)
  if (!binding.path.isVariableDeclarator() || !binding.constant) return undefined
  const { id, init } = binding.path.node
  if (!init) return undefined
  const value = binding.path.get('init') as Path
  if (id.type === 'Identifier') return creatorOf(value, depth + 1)
  if (id.type !== 'ObjectPattern') return undefined
  // `const { Router } = require('express')`, or `= express`
  const property = id.properties.find((p) => p.type === 'ObjectProperty' && p.value === binding.identifier)
  const from = required(value)
  const name = property && keyName(property)
  if (from !== undefined) return exported(from, name, CREATORS)
  return CREATORS.test(name ?? '') ? creatorOf(value, depth + 1) : undefined
}

type Annotation = { typeAnnotation?: unknown } | null | undefined

/** What a type annotation says: `Express`, `express.Router`, `FastifyInstance`. */
function typeStatus(path: Path, annotation: Annotation): RouterStatus {
  const type = annotation?.typeAnnotation as { type: string; typeName: { type: string; name: string; left: { name: string }; right: { name: string } } }
  if (type?.type !== 'TSTypeReference') return undefined
  const { left, right, name } = type.typeName
  const binding = path.scope.getBinding(left?.name ?? name)
  if (!binding) return undeclared(left?.name ?? name)
  if (!isImport(binding)) return undefined
  const owner = importedAs(binding, TYPES)
  return owner && right && !TYPES.test(right.name) ? null : owner
}

/** A place where a variable gets a value; `status` says what it is. */
type Write = { path: Path; status: () => RouterStatus }

function writesOf(binding: Binding): Write[] {
  return [binding.path as Path, ...(binding.constantViolations as Path[])].flatMap((path): Write[] => {
    const { node } = path
    if (binding.kind === 'param' && path === binding.path) return [{ path, status: () => parameterStatus(path) }]
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
      const typed = typeStatus(path, node.id.typeAnnotation)
      if (node.init) return [{ path, status: () => orType(routerOf(path.get('init') as Path), typed) }]
      // `let app` has no value yet.
      if (!path.parentPath?.parentPath?.isForXStatement()) return []
    }
    if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier' && /^(=|\|\|=|\?\?=)$/.test(node.operator)) {
      return [{ path, status: () => routerOf(path.get('right') as Path) }]
    }
    return [{ path, status: () => undefined }]
  })
}

/** The writes whose value can be in the variable at `use`. */
function reaching(writes: Write[], use: Path): Write[] {
  const inside = use.getFunctionParent()
  // A function can run at any time after it is created.
  if (writes.some(({ path }) => path.getFunctionParent() !== inside && path.listKey !== 'params')) return writes
  const at = use.node.start
  const after = writes.filter(({ path }) => path.node.end > at)
  if (use.findParent((p) => p.isLoop() && after.some(({ path }) => path === p || path.isDescendant(p)))) return writes
  const before = writes.filter((write) => !after.includes(write)).sort((a, b) => b.path.node.start - a.path.node.start)
  // Nothing from before a write that always runs is left.
  const last = before.findIndex(({ path }) => {
    if (path.listKey === 'params') return true
    const statement = path.parentPath as Path
    const conditional = path.isAssignmentExpression() && path.node.operator !== '='
    return !conditional && statement.isStatement() && statement.inList && use.isDescendant(statement.parentPath as Path)
  })
  return last < 0 ? before : before.slice(0, last + 1)
}

function parameterStatus(path: Path): RouterStatus {
  const { node } = path
  if (node.type === 'TSParameterProperty') return typeStatus(path, node.parameter.typeAnnotation)
  if (node.type !== 'Identifier') return undefined
  // `app.register(async (instance) => …)`: Fastify passes the plugin a router.
  const call = path.parentPath?.parentPath as Path
  const plugin = path.key === 0 && path.parentPath?.key === 0 && call?.isCallExpression() && (call.get('callee') as Path)
  if (plugin && plugin.isMemberExpression() && keyName(plugin.node) === 'register') {
    if (routerOf(plugin.get('object') as Path) === 'fastify') return 'fastify'
  }
  return typeStatus(path, node.typeAnnotation)
}

/** `this.app`, from every place in the class that sets or declares it. */
function fieldStatus(path: Path): RouterStatus {
  const name = keyName(path.node)
  const method = path.findParent((p) => (p.isFunction() && !p.isArrowFunctionExpression()) || p.isClassBody())
  const body = (method?.isClassBody() ? method : method?.parentPath) as Path | undefined
  if (!name || !body?.isClassBody()) return undefined
  const statuses: RouterStatus[] = []
  body.traverse({
    // Another class has its own `this`.
    Class: (p) => p.skip(),
    ClassProperty(p) {
      if (keyName(p.node) !== name) return
      const typed = typeStatus(p, p.node.typeAnnotation as Annotation)
      if (p.node.value) statuses.push(orType(routerOf(p.get('value') as Path), typed))
      else if (typed) statuses.push(typed)
    },
    TSParameterProperty(p) {
      if ((p.node.parameter as { name?: string }).name === name) statuses.push(parameterStatus(p))
    },
    AssignmentExpression(p) {
      const { left } = p.node
      if (left.type !== 'MemberExpression' || left.object.type !== 'ThisExpression' || keyName(left) !== name) return
      statuses.push(routerOf(p.get('right') as Path))
    },
  })
  return agreed(statuses)
}

/** What `routerOf` found for an expression, or `undefined` while it is looking. */
const answers = new WeakMap<object, RouterStatus>()

/** Whether `path`, an expression, is a router. */
export function routerOf(path: Path): RouterStatus {
  const { node } = path
  // Variables can be set from each other, so the same question can come back.
  if (!answers.has(node)) {
    answers.set(node, undefined)
    answers.set(node, resolve(path))
  }
  return answers.get(node)
}

function resolve(path: Path): RouterStatus {
  const { node, scope } = path
  const of = (key: string) => routerOf(path.get(key) as Path)
  switch (node.type) {
    case 'AwaitExpression':
      return of('argument')
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSTypeAssertion':
      return orType(of('expression'), typeStatus(path, node))
    case 'TSNonNullExpression':
    case 'ParenthesizedExpression':
      return of('expression')
    case 'AssignmentExpression':
      return node.operator === '=' ? of('right') : undefined
    case 'ConditionalExpression':
      return agreed([of('consequent'), of('alternate')])
    case 'LogicalExpression':
      return node.operator === '&&' ? of('right') : agreed([of('left'), of('right')])
    case 'CallExpression':
    case 'NewExpression': {
      const callee = path.get('callee') as Path
      const created = creatorOf(callee)
      if (created !== undefined || !callee.isMemberExpression()) return created
      const router = routerOf(callee.get('object') as Path)
      if (!router) return undefined
      const method = keyName(callee.node) ?? ''
      // `app.route('/x').get(handler)` has one argument too.
      const isSetting = node.arguments.length < 2 && !isRouteChain(callee.node.object)
      if (ROUTE_OR_SETTING.has(method)) return isSetting ? null : router
      return RETURNS_ROUTER.has(method) ? router : undefined
    }
    case 'MemberExpression':
      return node.object.type === 'ThisExpression' ? fieldStatus(path) : undefined
    case 'Identifier': {
      const binding = scope.getBinding(node.name)
      if (!binding) return undefined
      if (isImport(binding)) {
        // `import { app } from '@acme/web'` may be a router, `axios` is not.
        return importedAs(binding, /^$/) === undefined || /app|router|server/i.test(node.name) ? undefined : null
      }
      return agreed(reaching(writesOf(binding), path).map((write) => write.status()))
    }
    default:
      return /Literal$|^(Object|Array|Function|ArrowFunction|Class)Expression$/.test(node.type) ? null : undefined
  }
}

/** Whether `node` is `….route('/x')`, with or without handlers added to it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isRouteChain(node: any): boolean {
  if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return false
  return keyName(node.callee) === 'route' || isRouteChain(node.callee.object)
}

/** For every `object.method(…)` call in a parsed file, whether `object` is a router. */
export function findRouters(file: unknown): Map<unknown, RouterStatus> {
  const found = new Map<unknown, RouterStatus>()
  traverse(file as never, {
    CallExpression(path) {
      const callee = path.get('callee')
      if (callee.isMemberExpression()) found.set(path.node, routerOf(callee.get('object') as Path))
    },
  })
  return found
}
