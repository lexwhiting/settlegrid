/**
 * Adds SettleGrid billing to a file.
 *
 * `sg.wrap(handler, { method })` returns a function that takes
 * `(args, { headers })` and looks for the caller's API key there. A framework
 * calls a handler with its own arguments instead, such as `(req, res)`. So the
 * codemods add a `billed()` helper to the file: it is called the way the
 * framework calls handlers, and passes the key on to `sg.wrap`.
 */
import jscodeshift from 'jscodeshift'
import type { Collection, JSCodeshift } from 'jscodeshift'
import { isAlreadyWrapped, type CodemodContext } from './runner.js'
import { buildSettlegridInitStatement, SETTLEGRID_MCP_IMPORT } from './shared.js'

/** Build `billed(handler, { method })`. `method` is a name or an expression. */
export function buildBilledCall(
  j: JSCodeshift,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  method: any,
  helper = 'billed',
): ReturnType<JSCodeshift['callExpression']> {
  return j.callExpression(j.identifier(helper), [
    handler,
    j.objectExpression([
      j.property('init', j.identifier('method'), typeof method === 'string' ? j.literal(method) : method),
    ]),
  ])
}

/** Whether the file has a variable, function or parameter with this name. */
function usesName(j: JSCodeshift, root: Collection, name: string): boolean {
  return (
    root.find(j.Identifier, { name }).filter((p) => {
      const parent = p.parent.node
      const isPropertyName =
        (parent.property === p.node || parent.key === p.node) &&
        !parent.computed &&
        !parent.shorthand
      return !isPropertyName
    }).length > 0
  )
}

/** A CommonJS file: an `import` in it would be a syntax error. */
function isCommonJs(j: JSCodeshift, root: Collection, filename: string): boolean {
  if (/\.cjs$/.test(filename)) return true
  if (!/\.(jsx?|cts)$/.test(filename)) return false
  const esm = [j.ImportDeclaration, j.ExportNamedDeclaration, j.ExportDefaultDeclaration, j.ExportAllDeclaration]
  if (esm.some((type) => root.find(type as typeof j.ImportDeclaration).length > 0)) return false
  return ['require', 'module', 'exports'].some((name) => usesName(j, root, name))
}

/**
 * Parse `source`, let `billHandlers` change its handlers, and add the billing
 * code they need. `billHandlers` returns the helpers that the billed handlers use,
 * or `undefined` if it changed nothing. A file that is already monetized, can't be
 * parsed or has no handler to bill is returned as it is.
 */
export function monetize(
  source: string,
  ctx: CodemodContext,
  billHandlers: (j: JSCodeshift, root: Collection) => BilledHelper[] | undefined,
): string {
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
function addBilling(
  j: JSCodeshift,
  root: Collection,
  code: string,
  ctx: CodemodContext,
  helpers: BilledHelper[],
): void {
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

  const body = root.get().node.program.body
  // Only the ones at the top: a later import can follow a route.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const firstOther = body.findIndex((statement: any) =>
    commonJs
      ? statement.type !== 'VariableDeclaration' ||
        j(statement).find(j.CallExpression, { callee: { name: 'require' } }).length === 0
      : statement.type !== 'ImportDeclaration',
  )
  const index = firstOther < 0 ? body.length : firstOther
  if (index === 0 && body.length > 0) {
    // Keep a leading comment, such as a licence, at the top.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(added[0] as any).comments = body[0].comments
    body[0].comments = null
  }
  body.splice(index, 0, ...added)
}

/** A `billed()` helper: the handler's parameters, and what the returned function does with them. */
export interface BilledHelper {
  name: string
  comment: string
  /** Starts with `this` when the framework sets it for handlers. */
  params: string[]
  body: string
}

/** TypeScript files get the types that keep the handler's own type, so its parameters stay inferred. */
function helperSource(filename: string, { name, comment, params, body }: BilledHelper): string {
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
  return ${open}${start}
${code}
  }${close}
}`
}
