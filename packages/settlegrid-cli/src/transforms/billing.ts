// Adds SettleGrid billing to a file. `sg.wrap(handler, { method })` returns a function that takes `(args, { headers })`,
// but a framework calls a handler with its own arguments, such as `(req, res)`. So the codemods add a `billed()` helper:
// it is called the way the framework calls handlers, and passes the caller's API key on to `sg.wrap`.
import jscodeshift from 'jscodeshift'
import type { ASTNode, ASTPath, Collection, JSCodeshift } from 'jscodeshift'
import { isAlreadyWrapped, type CodemodContext } from './runner.js'
import { buildSettlegridInitStatement, SETTLEGRID_MCP_IMPORT } from './shared.js'

type Argument = Parameters<JSCodeshift['callExpression']>[1][number]

/** Build `billed(handler, { method })`. `method` is a name or an expression. */
export function buildBilledCall(j: JSCodeshift, handler: Argument, method: string | Argument, helper = 'billed') {
  const name = typeof method === 'string' ? j.literal(method) : method
  return j.callExpression(j.identifier(helper), [handler, j.objectExpression([j.property('init', j.identifier('method'), name as never)])])
}

/** Whether the file has a variable, function or parameter with this name. */
export function usesName(j: JSCodeshift, root: Collection, name: string): boolean {
  const isPropertyName = ({ node, parent: { node: parent } }: ASTPath) =>
    (parent.property === node || parent.key === node) && !parent.computed && !parent.shorthand
  return root.find(j.Identifier, { name }).some((path) => !isPropertyName(path))
}

/** A CommonJS file: an `import` in it would be a syntax error. */
function isCommonJs(j: JSCodeshift, root: Collection, filename: string): boolean {
  if (!/\.jsx?$/.test(filename)) return /\.c[jt]s$/.test(filename)
  const esm = [j.ImportDeclaration, j.ExportNamedDeclaration, j.ExportDefaultDeclaration, j.ExportAllDeclaration]
  if (esm.some((type) => root.find(type as typeof j.ImportDeclaration).length > 0)) return false
  return ['require', 'module', 'exports'].some((name) => usesName(j, root, name))
}

/**
 * Parse `source`, let `billHandlers` change its handlers, and add the helpers that it returns, if any. A file that is
 * already monetized, can't be parsed or has no handler to bill (`undefined`) is returned as it is.
 */
export function monetize(source: string, ctx: CodemodContext, billHandlers: (j: JSCodeshift, root: Collection) => BilledHelper[] | undefined): string {
  if (isAlreadyWrapped(source)) return source
  const shebang = /^#!.*\r?\n/.exec(source)?.[0] ?? '' // The printer would join a `#!` line and the line after it.
  const code = source.slice(shebang.length)
  const j = jscodeshift.withParser(/\.[mc]?ts$/.test(ctx.filename) ? 'ts' : 'tsx') // `<string>value` is a cast in a .ts file, and JSX in every other kind of file.
  let root: Collection
  try {
    root = j(code)
  } catch {
    // Unparseable TS/JS — don't break the run because of one file.
    return source
  }
  const helpers = billHandlers(j, root)
  if (!helpers) return source
  addBilling(j, root, code, ctx, helpers)
  return shebang + root.toSource({ quote: 'single' })
}

/** Add the SDK import, `const sg = settlegrid.init(…)` and the helpers after the imports at the top, in reach of every handler. */
function addBilling(j: JSCodeshift, root: Collection, code: string, ctx: CodemodContext, helpers: BilledHelper[]): void {
  const original = j(code) // declaring one of its names again would stop the file from loading
  const commonJs = isCommonJs(j, root, ctx.filename)
  const uses = (name: string) => helpers.some((helper) => `${helper.setup}${helper.body}`.includes(name))
  const imported = uses('SettleGridError') ? ['SettleGridError', 'settlegrid'] : ['settlegrid']
  const imports = [[SETTLEGRID_MCP_IMPORT, ...imported]]
  if (uses('CallStorage')) imports.unshift(['node:async_hooks', commonJs ? 'AsyncLocalStorage: CallStorage' : 'AsyncLocalStorage as CallStorage']) // Under a name of its own: a server may well use `AsyncLocalStorage` itself.
  for (const name of [...imported, ...(uses('CallStorage') ? ['CallStorage'] : []), 'sg', ...helpers.map((helper) => helper.name)]) {
    if (usesName(j, original, name)) throw new Error(`the file already uses the name "${name}"`)
  }
  const sources = helpers.map((helper) => helperSource(ctx.filename, helper))
  const generated = j(sources.join('\n'))
  const scope = original.find(j.Program).paths()[0].scope
  const isOwn = (name: string) => scope?.declares(name) || [j.TSEnumDeclaration, j.TSModuleDeclaration, j.TSImportEqualsDeclaration].some((type) => original.find(type as typeof j.TSEnumDeclaration, { id: { name } }).length > 0)
  const own = Object.getOwnPropertyNames(globalThis).find((name) => usesName(j, generated, name) && isOwn(name)) // It would take the place of the built-in that the helpers use.
  if (own) throw new Error(`the file has its own "${own}"`)
  const load = ([from, ...names]: string[]) => (commonJs ? `const { ${names.join(', ')} } = require('${from}')` : `import { ${names.join(', ')} } from '${from}'`)
  const parse = (statements: string) => j(statements).get().node.program.body
  const added = [...parse(imports.map(load).join('\n')), buildSettlegridInitStatement(j, ctx.toolSlug), ...sources.flatMap(parse)]

  const body: ASTNode[] = root.get().node.program.body
  // Only the ones at the top: a later import can follow a route. `require(register())` isn't one: code that runs first can add a route.
  const isRequire = (value?: ASTNode | null): boolean => value?.type === 'MemberExpression' ? !value.computed && isRequire(value.object)
    : j.CallExpression.check(value) && j.match(value.callee, { name: 'require' } as never) && value.arguments.every((one) => one.type === 'StringLiteral')
  const isName = (id: ASTNode) => id.type === 'Identifier' || (id.type === 'ObjectPattern' && id.properties.every((one) => 'value' in one && !('computed' in one && one.computed) && one.value.type === 'Identifier'))
  const isImport = (statement: ASTNode) => commonJs
    ? /Import/.test(statement.type) || (j.VariableDeclaration.check(statement) && statement.declarations.every((one) => 'init' in one && isName(one.id) && isRequire(one.init)))
    : statement.type === 'ImportDeclaration'
  const firstOther = body.findIndex((statement) => !isImport(statement))
  body.splice(firstOther < 0 ? body.length : firstOther, 0, ...added)
}

/** A `billed()` helper: the handler's parameters, and what the returned function does with them. */
export interface BilledHelper {
  name: string
  comment: string
  params: string[]
  takes?: string // the handler's type
  setup?: string // runs before the function is made
  body: string
}

/** TypeScript files get the types that keep the handler's own type, so its parameters stay inferred. */
function helperSource(filename: string, { name, comment, params, takes = '(...args: any[]) => any', setup = '', body }: BilledHelper): string {
  const typescript = /\.[mc]?tsx?$/.test(filename)
  const list = params.map((param) => (typescript ? `${param}: any${param.startsWith('...') ? '[]' : ''}` : param)).join(', ')
  const fill = (code: string) => code.replace(/\/\*:(:?) (.*?)\*\//g, (_match, generic, type) => (typescript ? (generic ? type : `: ${type}`) : '')).replaceAll('billed(', `${name}(`)
  const signature = typescript
    ? `${name}<H extends ${takes}>(handler: H, options: { method: string }): H`
    : `${name}(handler, options)`
  const [open, close] = typescript ? ['(', ') as H'] : ['', '']
  return `// ${comment}
function ${signature} {
${fill(setup)}  return ${open}async (${list}) => {
${fill(body)}
  }${close}
}`
}
