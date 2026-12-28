import type { MemberExpression } from 'jscodeshift'
import { buildBilledCall, monetize } from './billing.js'
import { findMethodCalls } from './routers.js'
import { looksLikeFunction } from './shared.js'
import type { Codemod } from './runner.js'

/**
 * The server passes a handler `(request, extra)`, and a tool's callback
 * `(args, extra)` or, for a tool without parameters, `(extra)`.
 */
const HELPER_BODY = `    const extra = args[args.length - 1]
    const failed = new Error('the tool reported an error')
    let result/*: any*/
    try {
      return await sg.wrap(async () => {
        result = await handler(...args)
        // Don't charge for a failed call, or one the client gave up on.
        if (result?.isError || extra?.signal?.aborted) throw failed
        return result
      }, options)({}, {
        metadata: extra?._meta ?? args[0]?.params?._meta,
        headers: { 'x-api-key': extra?.requestInfo?.headers['x-api-key'] },
      })
    } catch (error) {
      if (error === failed) return result
      throw error
    }`

/** Whether `node` can be evaluated twice: `'x'`, `NAME` or `tools.echo.name`, not `names[i++]`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isPlain(node: any): boolean {
  if (node?.type === 'MemberExpression') return !node.computed && isPlain(node.object)
  return /^(Identifier|StringLiteral|ThisExpression)$/.test(node?.type)
}

/**
 * Bill the tool calls of an MCP server:
 *   - `server.tool(name, …, handler)` and `server.registerTool(name, config, handler)`,
 *     if the file shows that `server` is an `McpServer`: by how it is created or by its type
 *   - `server.setRequestHandler(CallToolRequestSchema, handler)`
 *
 * Each handler becomes `billed(handler, { method })`. Other requests, such as
 * `tools/list`, stay free: clients send them before any call, without a key.
 *
 * What looks like a tool, but isn't converted, is reported through `ctx.onSkip`.
 */
export const addMcpTransform: Codemod = (source, ctx) =>
  monetize(source, ctx, (j, root) => {
    const calls = findMethodCalls(root.get().node)
    const hasTools = [...calls.values()].some(({ router, method }) => router === 'mcp' && /^(t|registerT)ool$/.test(method ?? ''))
    const notConverted: string[] = []
    let changed = false
    let hasCallHandler = false
    const report = (node: { loc?: { start: { line: number } } | null }, what: string) => {
      // `monetize` parses the file without its `#!` line.
      notConverted.push(`${what} (line ${(node.loc?.start.line ?? 0) + (source.startsWith('#!') ? 1 : 0)})`)
    }
    root.find(j.CallExpression).forEach((p) => {
      const { method = '', router, functions = [], firstArgument } = calls.get(p.node) ?? {}
      const args = p.node.arguments
      const [first] = args
      const last = args.length - 1
      const isHandler = last > 0 && (functions[last] ?? looksLikeFunction(args[last]))

      let name: unknown
      let looksLikeTool = method === 'registerToolTask'
      if (method === 'tool' || method === 'registerTool') {
        looksLikeTool = router === 'mcp' || (router === undefined && ((last > 0 && functions[last] !== false) || first?.type === 'SpreadElement'))
        if (router === 'mcp' && isPlain(first)) name = first
      } else if (method === 'setRequestHandler' && first) {
        const { type, name: variable, property } = first as { type: string; name?: string; property?: { name?: string } }
        const schema = firstArgument?.name ?? property?.name ?? variable
        const isCall = schema === 'CallToolRequestSchema' || (first as { value?: unknown }).value === 'tools/call'
        looksLikeTool = isCall || !(type === 'StringLiteral' || firstArgument?.source.startsWith('@modelcontextprotocol/'))
        // Added to `McpServer` tools or to another such handler, it can run those: that would charge a call twice.
        if (isCall && !hasTools && !hasCallHandler) name = 'call-tool'
        hasCallHandler ||= isCall
      } else if (method === 'update') {
        // A registered tool gets a new handler.
        looksLikeTool = first?.type === 'ObjectExpression' && first.properties.some((property) => 'key' in property && (property.key as { name?: string }).name === 'callback' && 'value' in property && looksLikeFunction(property.value))
      }

      if (name && isHandler && !args.some((argument) => argument.type === 'SpreadElement')) {
        args[last] = buildBilledCall(j, args[last], name)
        changed = true
      } else if (looksLikeTool) {
        report(p.node, `${method}()`)
      }
    })
    // `const add = server.registerTool.bind(server)`
    root.find(j.MemberExpression, { object: { type: 'MemberExpression' } }).forEach(({ node }) => {
      const { property } = node.object as MemberExpression
      const isPassedOn = /^(apply|bind|call)$/.test((node.property as { name?: string }).name ?? '')
      if (isPassedOn && 'name' in property && /^(t|registerT)ool$/.test(String(property.name))) report(node, `${property.name}`)
    })

    if (notConverted.length > 0) ctx.onSkip?.(`these look like tools but are not converted: ${notConverted.join(', ')}`)
    const comment =
      'Checks the API key the client sent (settlegrid-api-key in _meta, or x-api-key over HTTP), runs the tool, then charges the key.'
    return changed ? [{ name: 'billed', comment, params: ['...args'], body: HELPER_BODY }] : undefined
  })
