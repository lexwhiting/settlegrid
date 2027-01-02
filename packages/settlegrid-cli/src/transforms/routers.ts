/**
 * Finds the web routers in a file. `add-rest` changes a call such as
 * `app.get('/x', handler)` only if the file shows that `app` is one: a guess
 * would break code that happens to look the same (`cache.get(key, fallback)`).
 *
 * The rules are simple on purpose. A variable is a router if every value it is
 * ever given is one; which of them it has at the call is not worked out. What
 * they don't cover is "not shown", which `add-rest` reports to the developer.
 */
import babelTraverse, { type Binding, type NodePath } from '@babel/traverse'

// The package is CommonJS: Node's ES modules see the function as `default.default`.
export const traverse = (babelTraverse as unknown as { default?: typeof babelTraverse }).default ?? babelTraverse

export type RestFramework = 'express' | 'fastify' | 'hono' | 'koa'

/** What `object.method()` is called on: a router, an `McpServer`, `null` for what is certainly neither, `undefined` if the file doesn't show it. */
export type RouterStatus = RestFramework | 'mcp' | null | undefined

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Path = NodePath<any>

/** The exports of each package that create a router, and those that are the type of one. */
const PACKAGES: Record<string, { framework: RestFramework | 'mcp'; creators: string[]; types: string[] }> = {
  express: { framework: 'express', creators: ['default', 'Router'], types: ['Application', 'Express', 'IRouter', 'Router'] },
  'express-promise-router': { framework: 'express', creators: ['default'], types: [] },
  fastify: { framework: 'fastify', creators: ['default', 'fastify'], types: ['FastifyInstance'] },
  hono: { framework: 'hono', creators: ['Hono'], types: ['Hono'] },
  'hono/quick': { framework: 'hono', creators: ['Hono'], types: ['Hono'] },
  'hono/tiny': { framework: 'hono', creators: ['Hono'], types: ['Hono'] },
  '@hono/zod-openapi': { framework: 'hono', creators: ['OpenAPIHono'], types: ['OpenAPIHono'] },
  '@koa/router': { framework: 'koa', creators: ['default', 'Router'], types: ['default', 'Router'] },
  'koa-router': { framework: 'koa', creators: ['default'], types: ['default'] },
  '@modelcontextprotocol/sdk/server/mcp.js': { framework: 'mcp', creators: ['McpServer'], types: ['McpServer'] },
  '@modelcontextprotocol/sdk/server/mcp': { framework: 'mcp', creators: ['McpServer'], types: ['McpServer'] },
}

/** Packages that call routes instead of serving them: `axios.post('/x', body)`. */
const HTTP_CLIENTS = new Set(['axios', 'got', 'ky', 'superagent', 'supertest'])

/** JavaScript's own classes with a `get` or `delete` method. */
const COLLECTIONS = new Set(['FormData', 'Headers', 'Map', 'URLSearchParams', 'WeakMap'])

/** Methods that return the router they are called on, or a part of it. */
const RETURNS_ROUTER = new Set([
  ...['addHook', 'basePath', 'decorate', 'disable', 'enable', 'engine', 'notFound', 'onError', 'options'],
  ...['param', 'prefix', 'register', 'route', 'use', 'withTypeProvider'],
])
/** These do too, except with one argument: `app.get('setting')` returns the setting. */
const ROUTE_OR_SETTING = new Set(['all', 'delete', 'get', 'head', 'patch', 'post', 'put', 'set'])

/** `a.name` or `a?.name`. */
const isMember = (node: { type: string }) => /^(Optional)?MemberExpression$/.test(node.type)

/** `path`, an expression, without a cast: `app` in `(app as any)`. */
function bare(path: Path): Path {
  return /^(TS.*(Expression|Assertion)|ParenthesizedExpression)$/.test(path.node.type) ? bare(path.get('expression') as Path) : path
}
/** What `call` calls: `app.get` in `(app.get as any)('/x', handler)`. */
const calleeOf = (call: Path) => bare(call.get('callee') as Path)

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
export function keyName(node: any): string | undefined {
  const key = node.property ?? node.key
  if (key.type === 'StringLiteral') return key.value
  return node.computed ? undefined : key.name
}

export type Export = { source: string; name: string }

/**
 * The package export that `path`, an identifier, member or `require()`, stands
 * for. `require('x')` and `import * as x` count as the default export of `x`,
 * and `x.Router` as its export `Router`.
 */
export function exportOf(path: Path, depth = 0): Export | undefined {
  const { node, scope } = path
  if (depth > 20) return undefined
  if (node.type === 'CallExpression') {
    const [source] = node.arguments
    const isRequire = node.callee.name === 'require' && !scope.getBinding('require')
    return isRequire && source?.type === 'StringLiteral' ? { source: source.value, name: 'default' } : undefined
  }
  if (node.type === 'MemberExpression' || node.type === 'TSQualifiedName') {
    const owner = exportOf(path.get(node.type === 'MemberExpression' ? 'object' : 'left') as Path, depth + 1)
    const name = node.type === 'MemberExpression' ? keyName(node) : node.right.name
    return owner?.name === 'default' && name ? { source: owner.source, name } : undefined
  }
  const binding = node.type === 'Identifier' ? scope.getBinding(node.name) : undefined
  if (!binding) return undefined
  const { node: declared } = binding.path as Path
  const from = (binding.path.parent as { source?: { value: string } }).source?.value ?? ''
  switch (declared.type) {
    case 'ImportSpecifier':
      return { source: from, name: declared.imported.name ?? declared.imported.value }
    case 'ImportDefaultSpecifier':
    case 'ImportNamespaceSpecifier':
      return { source: from, name: 'default' }
    case 'TSImportEqualsDeclaration': {
      // `import express = require('express')`
      const source = declared.moduleReference.expression?.value
      return source && { source, name: 'default' }
    }
    case 'VariableDeclarator': {
      if (!declared.init || !binding.constant) return undefined
      const value = exportOf(binding.path.get('init') as Path, depth + 1)
      if (declared.id.type === 'Identifier') return value
      // `const { Router } = require('express')`
      const property = declared.id.properties?.find((p: { value?: unknown }) => p.value === binding.identifier)
      const name = property && keyName(property)
      return value?.name === 'default' && name ? { source: value.source, name } : undefined
    }
  }
  return undefined
}

/** Types that the file declares itself. Babel doesn't track them, so one can hide an import. */
let localTypes = new Set<string>()

/** What a type annotation says: `Express`, `express.Router`, `FastifyInstance`. */
function typeStatus(path: Path): RouterStatus {
  const type = path.node?.typeAnnotation?.typeAnnotation ?? path.node?.typeAnnotation
  if (type?.type !== 'TSTypeReference' || localTypes.has(type.typeName.left?.name ?? type.typeName.name)) return undefined
  const at = (path.node.typeAnnotation === type ? 'typeAnnotation' : 'typeAnnotation.typeAnnotation') + '.typeName'
  const found = exportOf(path.get(at) as Path)
  const known = found && Object.hasOwn(PACKAGES, found.source) ? PACKAGES[found.source] : undefined
  return known?.types.includes(found?.name ?? '') ? known.framework : undefined
}

/** What calling `callee`, or using it with `new`, creates. */
function createdBy(callee: Path): RouterStatus {
  const { node, scope, parent } = callee
  if (parent.type === 'NewExpression' && COLLECTIONS.has(node.name) && !scope.getBinding(node.name)) return null
  const found = exportOf(callee)
  if (!found) return undefined
  if (HTTP_CLIENTS.has(found.source)) return null
  const known = Object.hasOwn(PACKAGES, found.source) ? PACKAGES[found.source] : undefined
  return known?.creators.includes(found.name) ? known.framework : undefined
}

/** `app.register(async (instance) => …)`: Fastify passes the plugin a router. */
function isFastifyInstance(parameter: Path): boolean {
  const plugin = parameter.parentPath as Path
  const call = plugin.parentPath as Path
  // `({ redis }) => …` takes something out of the instance.
  if (parameter.node.type !== 'Identifier') return false
  if (parameter.listKey !== 'params' || parameter.key !== 0 || plugin.listKey !== 'arguments' || plugin.key !== 0) return false
  const callee = calleeOf(call)
  return callee.isMemberExpression() && keyName(callee.node) === 'register' && routerOf(callee.get('object') as Path) === 'fastify'
}

/** A variable or parameter: what all the values it is ever given agree on. */
function variableStatus(path: Path, binding: Binding): RouterStatus {
  const found = exportOf(path)
  if (found) return HTTP_CLIENTS.has(found.source) ? null : undefined
  const declared = binding.path as Path
  const name = declared.isVariableDeclarator() ? (declared.get('id') as Path) : declared
  // In `{ redis }: FastifyInstance`, the type is not that of `redis`.
  const typed = name.isIdentifier() ? typeStatus(name) : undefined
  const writes = [declared, ...(binding.constantViolations as Path[])].flatMap((write): RouterStatus[] => {
    const { node } = write
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
      if (node.init) return [routerOf(write.get('init') as Path)]
      // `let app` gives it no value, `for (const app of apps)` does.
      return write.parentPath?.parentPath?.isForXStatement() ? [undefined] : []
    }
    if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier' && /^(=|\|\|=|\?\?=)$/.test(node.operator)) {
      return [routerOf(write.get('right') as Path)]
    }
    return [isFastifyInstance(write) ? 'fastify' : undefined]
  })
  return agreed(writes.length > 0 ? writes.map((status) => orType(status, typed)) : [typed])
}

/** `this.app`: only its type counts, since a field can be set from anywhere. */
function fieldStatus(path: Path): RouterStatus {
  const name = keyName(path.node)
  const method = path.findParent((p) => (p.isFunction() && !p.isArrowFunctionExpression()) || p.isClassBody())
  const body = (method?.isClassBody() ? method : method?.parentPath) as Path | undefined
  if (!name || !body?.isClassBody()) return undefined
  const at = path.findParent((p) => p.parentPath === body)
  // There, `this` is the class.
  if (at?.isStaticBlock() || (at?.node as { static?: boolean }).static) return undefined
  const members = body.get('body') as Path[]
  const constructor = members.find((member) => member.isClassMethod({ kind: 'constructor' }))
  // `constructor(private app: Express)` declares a field too.
  const parameters = ((constructor?.get('params') ?? []) as Path[]).filter((p) => p.node.type === 'TSParameterProperty')
  const field = members.find((member) => member.isClassProperty() && !member.node.static && keyName(member.node) === name)
  const parameter = parameters.map((p) => p.get('parameter') as Path).find((p) => p.node.name === name)
  return typeStatus((field ?? parameter ?? path) as Path)
}

/** What was found for an expression or variable, or `undefined` while it is looked up. */
const answers = new WeakMap<object, RouterStatus>()
let waiting = 0 // how many questions wait for the answer to another one

/** `find()`, once for each `subject`. Variables can be set from each other, so a question can come back. After 500 steps, the file doesn't show it. */
function answerFor(subject: object, find: () => RouterStatus): RouterStatus {
  if (!answers.has(subject)) {
    answers.set(subject, undefined)
    if (++waiting <= 500) answers.set(subject, find())
    waiting--
  }
  return answers.get(subject)
}

/** Whether `path`, an expression, is a router. */
function routerOf(path: Path): RouterStatus {
  return answerFor(path.node, () => resolve(path))
}

function resolve(path: Path): RouterStatus {
  const { node } = path
  const of = (key: string) => routerOf(path.get(key) as Path)
  switch (node.type) {
    case 'AwaitExpression':
      return of('argument')
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSTypeAssertion':
      return orType(of('expression'), typeStatus(path))
    case 'TSNonNullExpression':
    case 'ParenthesizedExpression':
      return of('expression')
    case 'ConditionalExpression':
      return agreed([of('consequent'), of('alternate')])
    case 'LogicalExpression':
      return agreed([of('left'), of('right')])
    case 'CallExpression':
    case 'OptionalCallExpression':
    case 'NewExpression': {
      const callee = calleeOf(path)
      const created = createdBy(callee)
      if (created !== undefined || !isMember(callee.node)) return created
      const method = keyName(callee.node) ?? ''
      // `app.route('/x').get(handler)` has one argument too.
      const isRoute = ROUTE_OR_SETTING.has(method) && (node.arguments.length > 1 || routePathOf(callee.get('object') as Path))
      return isRoute || RETURNS_ROUTER.has(method) ? routerOf(callee.get('object') as Path) || undefined : undefined
    }
    case 'MemberExpression':
      return node.object.type === 'ThisExpression' ? fieldStatus(path) : undefined
    case 'Identifier': {
      const binding = path.scope.getBinding(node.name)
      return binding && answerFor(binding, () => variableStatus(path, binding))
    }
    case 'ObjectExpression':
      // `{ ...app }` has the methods of `app`.
      return node.properties.some((property: { type: string }) => property.type === 'SpreadElement') ? undefined : null
    case 'ArrayExpression':
    case 'StringLiteral':
    case 'TemplateLiteral':
      return null
  }
  return undefined
}

/** The value of a variable that is given just one: `const a = value`, or `let a; a = value`. */
function onlyValueOf(binding: Binding | undefined): Path | undefined {
  const declared = binding?.path as Path | undefined
  if (!binding || !declared?.isVariableDeclarator() || declared.node.id.type !== 'Identifier') return undefined
  if (binding.constant) return declared.node.init ? (declared.get('init') as Path) : undefined
  const [write, ...others] = binding.constantViolations as Path[]
  const isOnly = !declared.node.init && others.length === 0 && write.isAssignmentExpression({ operator: '=' })
  return isOnly && write.node.left.type === 'Identifier' ? (write.get('right') as Path) : undefined
}

/**
 * The path argument of the `.route('/x')` that `path`, an expression, comes
 * from: `app.route('/x')` itself, with handlers added to it, or in a variable.
 */
function routePathOf(path: Path, depth = 0): Path | undefined {
  const { node, scope } = path
  if (depth > 100) return undefined
  if (/^(TS.*(Expression|Assertion)|ParenthesizedExpression)$/.test(node.type)) return routePathOf(path.get('expression') as Path, depth + 1)
  if (node.type === 'Identifier') {
    const value = onlyValueOf(scope.getBinding(node.name))
    return value && routePathOf(value, depth + 1)
  }
  if (!/^(Optional)?CallExpression$/.test(node.type)) return undefined
  const callee = calleeOf(path)
  const method = (isMember(callee.node) && keyName(callee.node)) || ''
  if (ROUTE_OR_SETTING.has(method) || method === 'options') return routePathOf(callee.get('object') as Path, depth + 1)
  // Hono's `app.route('/x', other)` and Fastify's `app.route({ … })` return the app.
  const isRoute = method === 'route' && node.arguments.length === 1 && node.arguments[0].type !== 'ObjectExpression'
  return isRoute ? (path.get('arguments.0') as Path) : undefined
}

type FunctionNode = { params: unknown[] }

/** The function that `path`, an expression, is. `false` if it is something else, `undefined` if the file doesn't show it. */
function functionOf(path: Path, depth = 0): FunctionNode | false | undefined {
  const { node, scope } = path
  if (depth > 20) return undefined
  if (/^TS.*(Expression|Assertion)$/.test(node.type)) return functionOf(path.get('expression') as Path, depth + 1)
  if (/^(ArrowFunctionExpression|FunctionDeclaration|FunctionExpression)$/.test(node.type)) return node as unknown as FunctionNode
  if (/^(Array|Binary|Object)Expression$|Literal$/.test(node.type)) return false
  const binding = node.type === 'Identifier' ? scope.getBinding(node.name) : undefined
  if (binding?.constant && binding.path.isFunctionDeclaration()) return binding.path.node
  const value = onlyValueOf(binding)
  return value && functionOf(value, depth + 1)
}

/** A variable, or what a CommonJS file exports, with the values it is given: `undefined` for one that the file doesn't show. */
type Variable = Binding | { values: Array<Path | undefined> }
const toolAnswers = new WeakMap<Variable, boolean | undefined>() // what `toolOf` has found for a variable
const exported = new WeakMap<object, Variable>() // for each file, what it exports

/** Whether `path` is the name `name`, and the file has no variable of that name. */
const isGlobal = ({ node, scope }: Path, name: string) => node.type === 'Identifier' && node.name === name && !scope.getBinding(name)
/** `module.exports` or `exports`. They start as the same object, so they count as one variable. */
const isExports = (path: Path) => isGlobal(path, 'exports') || (isMember(path.node) && keyName(path.node) === 'exports' && isGlobal(bare(path.get('object') as Path), 'module'))

/** What gets the value when `path` is written to: `path` itself, or the pattern around it, as in `[path] = list`. */
function targetOf(path: Path): Path | undefined {
  let at = path
  while (/^(\w+Pattern|ObjectProperty|RestElement|TS\w+|ParenthesizedExpression)$/.test(at.parent.type)) at = at.parentPath as Path
  return at.key === 'left' && /^(Assignment|For)/.test(at.parent.type) ? at : undefined
}

function exportsOf(path: Path): Variable {
  const file = path.scope.getProgramParent().path as Path
  const values: Array<Path | undefined> = []
  if (!exported.has(file.node)) {
    exported.set(file.node, { values })
    file.traverse({
      'Identifier|MemberExpression'(at: Path) {
        const target = isExports(at) && targetOf(at)
        if (target) values.push(target.parent.type === 'AssignmentExpression' && !/Pattern$/.test(target.node.type) ? (target.parentPath!.get('right') as Path) : undefined)
        // `module` itself can be passed on, and get its `exports` there.
        const { parent, key } = at
        if (isGlobal(at, 'module') && at.isReferencedIdentifier() && !/^(Unary|Binary)/.test(parent.type) && !(key === 'object' && keyName(parent))) values.push(undefined)
      },
    } as never)
  }
  return exported.get(file.node)!
}

/** Whether `path`, an expression, is a tool: `server.registerTool(…)`, or a variable that gets one. `undefined` if the file doesn't show it. */
function toolOf(path: Path): boolean | undefined {
  const found = toolOrVariable(path)
  if (typeof found !== 'object') return found
  if (!toolAnswers.has(found)) findTools(found)
  return toolAnswers.get(found)
}

/** The same, but for a variable of the file the variable itself. */
function toolOrVariable(cast: Path): Variable | boolean | undefined {
  const path = bare(cast)
  const { node, scope } = path
  const binding = node.type === 'Identifier' ? scope.getBinding(node.name) : undefined
  if (binding) return binding
  if (isExports(path)) return exportsOf(path)
  if (node.type === 'AssignmentExpression') return toolOrVariable(path.get('right') as Path)
  if (/^(New|Object|This)Expression$|Function|Literal$/.test(node.type)) return false
  const called = /CallExpression$/.test(node.type) ? calleeOf(path) : undefined
  if (called && isMember(called.node) && /^(t|registerT)ool$/.test(keyName(called.node) ?? '')) return true
  return called && createdBy(called) !== undefined ? false : undefined
}

/** Answers for `start` and all variables its value can come from. Each is read once per file, and passes its answer on once. */
function findTools(start: Variable): void {
  const users = new Map<Variable, Variable[]>([[start, []]]) // for each variable, those that are set from it
  const known = new Map<boolean | undefined, Variable[]>([[undefined, []], [true, []], [false, []]])
  for (const [binding] of users) {
    const values = 'values' in binding ? binding.values : ([binding.path, ...binding.constantViolations] as Path[]).map((write) => {
      const [name, value] = (write.isAssignmentExpression() ? ['left', 'right'] : ['id', 'init']).map((key) => write.get(key) as Path | undefined)
      return name?.node?.type === 'Identifier' && value?.node ? value : undefined
    })
    for (const value of values) {
      const found = value && toolOrVariable(value)
      if (typeof found !== 'object') known.get(found)!.push(binding)
      else if (toolAnswers.has(found)) known.get(toolAnswers.get(found))!.push(binding)
      else if (users.get(found)?.push(binding) === undefined) users.set(found, [binding])
    }
  }
  for (const binding of users.keys()) toolAnswers.set(binding, false)
  for (const answer of [undefined, true]) { // a tool counts for more than what isn't shown
    for (const binding of known.get(answer)!) {
      if (toolAnswers.get(binding) !== answer) for (const user of users.get(binding)!) known.get(answer)!.push(user)
      toolAnswers.set(binding, answer)
    }
  }
}

/** Every place that gives a tool a new handler: `added.handler = run`, `[added.callback] = [run]`. With `hasTools`, also those that may. */
export function findNewHandlers(file: unknown, hasTools: boolean): Array<{ loc?: { start: { line: number } } }> {
  const found: Path['node'][] = []
  traverse(file as never, {
    'MemberExpression|OptionalMemberExpression'(path: Path) {
      // `added[key] = run` can be a new handler too.
      if (!targetOf(path) || !/^(callback|handler)$/.test(keyName(path.node) ?? 'handler')) return
      if (toolOf(path.get('object') as Path) ?? (hasTools && keyName(path.node))) found.push(path.node)
    },
  } as never)
  return found
}

export interface MethodCall {
  method: string | undefined
  /** Whether the object that the method is called on is a router. */
  router: RouterStatus
  /** Whether that object, and the first argument, is a tool that the file registers. */
  isTool: [boolean | undefined, boolean | undefined]
  /** The path argument, if the object comes from `app.route('/x')`. */
  routePath: unknown
  /** For each argument, the function it is. */
  functions: Array<FunctionNode | false | undefined>
  firstArgument: Export | undefined // the package export that it stands for
}

/** Every `object.method(argument)` call in a parsed file. */
export function findMethodCalls(file: unknown): Map<unknown, MethodCall> {
  const calls = new Map<unknown, MethodCall>()
  localTypes = new Set()
  traverse(file as never, {
    'TSTypeAliasDeclaration|TSInterfaceDeclaration|TSTypeParameter'(path: Path) {
      localTypes.add(path.node.id?.name ?? path.node.name?.name ?? path.node.name)
    },
    TSModuleDeclaration(path: Path) {
      // `declare module 'fastify' { interface FastifyInstance { … } }` adds to the imported type.
      if (path.node.id.type === 'StringLiteral' || path.node.global) path.skip()
    },
  } as never)
  traverse(file as never, {
    'CallExpression|OptionalCallExpression'(path: Path) {
      const callee = calleeOf(path)
      if (!isMember(callee.node)) return
      const object = callee.get('object') as Path
      const args = path.get('arguments') as Path[]
      calls.set(path.node, { method: keyName(callee.node), router: routerOf(object), isTool: [toolOf(object), args[0] && toolOf(args[0])], routePath: routePathOf(object)?.node, functions: args.map((argument) => functionOf(argument)), firstArgument: args[0] && exportOf(args[0]) })
    },
  } as never)
  return calls
}
