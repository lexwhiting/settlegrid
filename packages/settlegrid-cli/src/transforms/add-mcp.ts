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
    root.find(j.CallExpression).forEach((p) => {
      const { method = '', router, functions = [], firstArgument } = calls.get(p.node) ?? {}
      const args = p.node.arguments
      const [first] = args
      const last = args.length - 1
      const isHandler = last > 0 && (functions[last] ?? looksLikeFunction(args[last]))

      let name: unknown
      let looksLikeTool = /^registerTool/.test(method)
      if (method === 'tool' || method === 'registerTool') {
        looksLikeTool = router === 'mcp' || (router === undefined && (isHandler || method === 'registerTool'))
        // The name is used twice, so evaluating it must not change anything: not `names[i++]`.
        const isPlain = /^(Identifier|StringLiteral)$/.test(first?.type) || (first?.type === 'MemberExpression' && !first.computed)
        if (router === 'mcp' && isPlain) name = first
      } else if (method === 'setRequestHandler' && first) {
        const { type, name: variable, property } = first as { type: string; name?: string; property?: { name?: string } }
        const schema = firstArgument?.name ?? property?.name ?? variable
        const isCall = schema === 'CallToolRequestSchema' || (first as { value?: unknown }).value === 'tools/call'
        looksLikeTool = isCall || (type !== 'StringLiteral' && !/Schema$/.test(schema ?? ''))
        // Behind `McpServer` tools it would run them, and charge each call twice.
        if (isCall && !hasTools) name = 'call-tool'
      } else if (method === 'update') {
        // A registered tool gets a new handler.
        looksLikeTool = first?.type === 'ObjectExpression' && first.properties.some((property) => 'key' in property && (property.key as { name?: string }).name === 'callback')
      }

      if (name && isHandler && !args.some((argument) => argument.type === 'SpreadElement')) {
        args[last] = buildBilledCall(j, args[last], name)
        changed = true
      } else if (looksLikeTool) {
        // `monetize` parses the file without its `#!` line.
        const line = (p.node.loc?.start.line ?? 0) + (source.startsWith('#!') ? 1 : 0)
        notConverted.push(`${method}() (line ${line})`)
      }
    })

    if (notConverted.length > 0) ctx.onSkip?.(`these look like tools but are not converted: ${notConverted.join(', ')}`)
    const comment =
      'Checks the API key the client sent (settlegrid-api-key in _meta, or x-api-key over HTTP), runs the tool, then charges the key.'
    return changed ? [{ name: 'billed', comment, params: ['...args'], body: HELPER_BODY }] : undefined
  })
