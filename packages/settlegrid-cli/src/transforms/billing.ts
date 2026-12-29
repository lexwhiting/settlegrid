/**
 * Adds SettleGrid billing to a file. `sg.wrap(handler, { method })` returns a function that takes `(args, { headers })`,
 * but a framework calls a handler with its own arguments, such as `(req, res)`. So the codemods add a `billed()` helper:
 * it is called the way the framework calls handlers, and passes the caller's API key on to `sg.wrap`.
 */
import jscodeshift from 'jscodeshift'
import type { ASTNode, ASTPath, Collection, JSCodeshift } from 'jscodeshift'
import { isAlreadyWrapped, type CodemodContext } from './runner.js'
import { buildSettlegridInitStatement, SETTLEGRID_MCP_IMPORT } from './shared.js'

type Argument = Parameters<JSCodeshift['callExpression']>[1][number]

/** Build `billed(handler, { method })`. `method` is a name or an expression. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function buildBilledCall(j: JSCodeshift, handler: Argument, method: any, helper = 'billed') {
  const name = typeof method === 'string' ? j.literal(method) : method
  const options = j.objectExpression([j.property('init', j.identifier('method'), name)])
  return j.callExpression(j.identifier(helper), [handler, options])
}

/** Whether the file has a variable, function or parameter with this name. */
function usesName(j: JSCodeshift, root: Collection, name: string): boolean {
  const isPropertyName = ({ node, parent: { node: parent } }: ASTPath) =>
    (parent.property === node || parent.key === node) && !parent.computed && !parent.shorthand
  return root.find(j.Identifier, { name }).some((path) => !isPropertyName(path))
}

/** A CommonJS file: an `import` in it would be a syntax error. */
function isCommonJs(j: JSCodeshift, root: Collection, filename: string): boolean {
  if (/\.cjs$/.test(filename)) return true
  if (!/\.(jsx?|cts)$/.test(filename)) return false
  const esm = [j.ImportDeclaration, j.ExportNamedDeclaration, j.ExportDefaultDeclaration, j.ExportAllDeclaration]
  if (esm.some((type) => root.find(type as typeof j.ImportDeclaration).length > 0)) return false
  return ['require', 'module', 'exports'].some((name) => usesName(j, root, name))
}

type BillHandlers = (j: JSCodeshift, root: Collection) => BilledHelper[] | undefined

/**
 * Parse `source`, let `billHandlers` change its handlers, and add the helpers that it returns: `undefined` if it
 * changed nothing. A file that is already monetized, can't be parsed or has no handler to bill is returned as it is.
 */
export function monetize(source: string, ctx: CodemodContext, billHandlers: BillHandlers): string {
  if (isAlreadyWrapped(source)) return source
  // The printer would join a `#!` line and the line after it.
  const shebang = /^#!.*\r?\n/.exec(source)?.[0] ?? ''
  const code = source.slice(shebang.length)
  // `<string>value` is a cast in a .ts file, and JSX in every other kind of file.
  const j = jscodeshift.withParser(/\.[mc]?ts$/.test(ctx.filename) ? 'ts' : 'tsx')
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

/**
 * Add the SDK import, `const sg = settlegrid.init(…)` and the helpers right after the
 * imports at the top, in reach of every handler, also one registered inside a function.
 */
function addBilling(j: JSCodeshift, root: Collection, code: string, ctx: CodemodContext, helpers: BilledHelper[]): void {
  const original = j(code)
  const imported = helpers.some((helper) => helper.body.includes('SettleGridError')) ? ['SettleGridError', 'settlegrid'] : ['settlegrid']
  for (const name of [...imported, 'sg', ...helpers.map((helper) => helper.name)]) {
    // Declaring it a second time would stop the file from loading.
    if (usesName(j, original, name)) throw new Error(`the file already uses the name "${name}"`)
  }
  const commonJs = isCommonJs(j, root, ctx.filename)
  const sdkImport = commonJs
    ? `const { ${imported.join(', ')} } = require('${SETTLEGRID_MCP_IMPORT}')`
    : `import { ${imported.join(', ')} } from '${SETTLEGRID_MCP_IMPORT}'`
  const parse = (statements: string) => j(statements).get().node.program.body
  const added = [...parse(sdkImport), buildSettlegridInitStatement(j, ctx.toolSlug), ...helpers.flatMap((helper) => parse(helperSource(ctx.filename, helper)))]

  const body: ASTNode[] = root.get().node.program.body
  // Only the ones at the top: a later import can follow a route.
  const firstOther = body.findIndex((statement) =>
    commonJs
      ? statement.type !== 'VariableDeclaration' ||
        j(statement).find(j.CallExpression, { callee: { name: 'require' } }).length === 0
      : statement.type !== 'ImportDeclaration',
  )
  body.splice(firstOther < 0 ? body.length : firstOther, 0, ...added)
}

/** A `billed()` helper: the handler's parameters, and what the returned function does with them. */
export interface BilledHelper {
  name: string
  comment: string
  /** Starts with `this` when the framework sets it for handlers. */
  params: string[]
  /** Statements that run before the function is made. */
  setup?: string
  body: string
}

/** TypeScript files get the types that keep the handler's own type, so its parameters stay inferred. */
function helperSource(filename: string, { name, comment, params, setup = '', body }: BilledHelper): string {
  const typescript = /\.[mc]?tsx?$/.test(filename)
  const list = params
    .filter((param) => typescript || param !== 'this')
    .map((param) => (typescript ? `${param}: any${param.startsWith('...') ? '[]' : ''}` : param))
    .join(', ')
  const code = body.replace(/\/\*:(:?) (.*?)\*\//g, (_match, generic, type) => (typescript ? (generic ? type : `: ${type}`) : ''))
  const signature = typescript
    ? `${name}<H extends (...args: any[]) => any>(handler: H, options: { method: string }): H`
    : `${name}(handler, options)`
  const [open, close] = typescript ? ['(', ') as H'] : ['', '']
  const start = params[0] === 'this' ? `async function (${list}) {` : `async (${list}) => {`
  return `// ${comment}
function ${signature} {
${setup}  return ${open}${start}
${code}
  }${close}
}`
}
