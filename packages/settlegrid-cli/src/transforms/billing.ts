/**
 * Adds SettleGrid billing to a file.
 *
 * NOTE ON THE SDK API: `sg.wrap(handler, { method })` returns a function
 * that takes `(args, { headers, metadata })` and looks for the caller's API
 * key in that second argument. A framework calls a handler with its own
 * arguments instead, `(req, res)` for example, so a handler can't be replaced
 * with `sg.wrap(handler)`. The codemods add a small `billed()` helper to the
 * file: it is called the way the framework calls handlers, and passes the
 * request's headers or metadata on to `sg.wrap`.
 */
import jscodeshift from 'jscodeshift'
import type { Collection, JSCodeshift } from 'jscodeshift'
import type { CodemodContext } from './runner.js'
import { buildSettlegridInitStatement, SETTLEGRID_MCP_IMPORT } from './shared.js'

/**
 * Detect whether a file has already been monetized so subsequent runs
 * are no-ops. Treats ANY import or require of `@settlegrid/mcp` or a subpath
 * (`@settlegrid/mcp/kernel`, `@settlegrid/mcp/rest`, …) OR any
 * `settlegrid.init(…)` call as sufficient evidence.
 */
export function isAlreadyWrapped(source: string): boolean {
  return (
    /(?:from\s+|require\(\s*)['"]@settlegrid\/mcp(?:\/[^'"]*)?['"]/.test(source) ||
    /settlegrid\s*\.\s*init\s*\(/.test(source)
  )
}

/** Build `billed(handler, { method })`. `method` is a name or an expression. */
export function buildBilledCall(
  j: JSCodeshift,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  method: any,
): ReturnType<JSCodeshift['callExpression']> {
  return j.callExpression(j.identifier('billed'), [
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
  if (!/\.jsx?$/.test(filename)) return false
  const esm = [j.ImportDeclaration, j.ExportNamedDeclaration, j.ExportDefaultDeclaration, j.ExportAllDeclaration]
  if (esm.some((type) => root.find(type as typeof j.ImportDeclaration).length > 0)) return false
  return ['require', 'module', 'exports'].some((name) => usesName(j, root, name))
}

/**
 * Parse `source`, let `billHandlers` change its handlers, and add the billing
 * code they need. `billHandlers` returns whether it changed one, and the source
 * of the `billed()` helper if it used that. A file that is already monetized,
 * can't be parsed or has no handler to bill is returned as it is.
 */
export function monetize(
  source: string,
  ctx: CodemodContext,
  billHandlers: (j: JSCodeshift, root: Collection) => { changed: boolean; helper?: string },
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
  const { changed, helper } = billHandlers(j, root)
  if (!changed) return source
  addBilling(j, root, code, ctx, helper)
  return shebang + root.toSource({ quote: 'single' })
}

/**
 * Add the SDK import, `const sg = settlegrid.init(…)` and the helper to the top
 * level of the file, right after its imports. There they are in reach of every
 * handler, including one registered inside a function.
 */
function addBilling(
  j: JSCodeshift,
  root: Collection,
  code: string,
  ctx: CodemodContext,
  helper = '',
): void {
  const original = j(code)
  const imported = ['SettleGridError', 'settlegrid'].filter((name) => name === 'settlegrid' || helper.includes(name))
  for (const name of [...imported, 'sg', ...(helper ? ['billed'] : [])]) {
    // Declaring it a second time would stop the file from loading.
    if (usesName(j, original, name)) throw new Error(`the file already uses the name "${name}"`)
  }
  const commonJs = isCommonJs(j, root, ctx.filename)
  const sdkImport = commonJs
    ? `const { ${imported.join(', ')} } = require('${SETTLEGRID_MCP_IMPORT}')`
    : `import { ${imported.join(', ')} } from '${SETTLEGRID_MCP_IMPORT}'`
  const parse = (statements: string) => j(statements).get().node.program.body
  const added = [...parse(sdkImport), buildSettlegridInitStatement(j, ctx.toolSlug), ...parse(helper)]

  const body = root.get().node.program.body
  let index = 0
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body.forEach((statement: any, i: number) => {
    const isImport = commonJs
      ? statement.type === 'VariableDeclaration' &&
        j(statement).find(j.CallExpression, { callee: { name: 'require' } }).length > 0
      : statement.type === 'ImportDeclaration'
    if (isImport) index = i + 1
  })
  if (index === 0 && body.length > 0) {
    // Keep a leading comment, such as a licence, at the top.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(added[0] as any).comments = body[0].comments
    body[0].comments = null
  }
  body.splice(index, 0, ...added)
}

/**
 * Source of the `billed()` helper. `params` are the handler's parameters and
 * `body` what the returned function does with them. TypeScript files get the
 * types that keep the handler's own type, so its parameters stay inferred.
 */
export function billedHelper(filename: string, comment: string, params: string[], body: string): string {
  const typescript = /\.[mc]?tsx?$/.test(filename)
  const typed = params
    .map((param) => (typescript ? `${param}: any${param.startsWith('...') ? '[]' : ''}` : param))
    .join(', ')
  const code = body.replace(/\/\*: (.*?)\*\//g, typescript ? ': $1' : '')
  const signature = typescript
    ? 'billed<H extends (...args: any[]) => any>(handler: H, options: { method: string }): H'
    : 'billed(handler, options)'
  const [open, close] = typescript ? ['(', ') as H'] : ['', '']
  return `// ${comment}
function ${signature} {
  return ${open}async (${typed}) => {
${code}
  }${close}
}`
}
