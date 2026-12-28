import type { Collection, JSCodeshift } from 'jscodeshift'
import { buildBilledCall, monetize } from './billing.js'
import { extractMcpMethodName, looksLikeFunction } from './shared.js'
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
        // Don't charge for a failed call.
        if (result?.isError) throw failed
        return result
      }, options)({}, {
        metadata: extra?._meta ?? args[0]?.params?._meta,
        headers: { 'x-api-key': extra?.requestInfo?.headers['x-api-key'] },
      })
    } catch (error) {
      if (error === failed) return result
      throw error
    }`

/** Whether tools are registered on `node`: `server`, `this.mcp`, or a variable set to `new McpServer()`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isServer(j: JSCodeshift, root: Collection, node: any): boolean {
  if (node?.type === 'MemberExpression') return /server|mcp/i.test(node.property.name ?? '')
  if (node?.type !== 'Identifier') return false
  if (/server|mcp/i.test(node.name)) return true
  const declared = root.find(j.VariableDeclarator, { id: { name: node.name } })
  return declared.find(j.NewExpression, { callee: { name: 'McpServer' } }).length > 0
}

/**
 * Bill the tool calls of an MCP server:
 *   - `server.setRequestHandler(CallToolRequestSchema, handler)`
 *   - `server.tool(name, …, handler)` and `server.registerTool(name, config, handler)`
 *
 * Each handler becomes `billed(handler, { method })`. Other requests, such as
 * `tools/list`, stay free: clients send them before any call, without a key.
 *
 * Files without a tool-call handler are returned unchanged. What looks like a tool, but can't be
 * converted, is reported through `ctx.onSkip`.
 */
export const addMcpTransform: Codemod = (source, ctx) =>
  monetize(source, ctx, (j, root) => {
    let changed = false
    const notConverted: string[] = []
    root.find(j.CallExpression).forEach((p) => {
      const { callee, arguments: args } = p.node
      if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier') return
      if (args.length < 2) return

      const { name } = callee.property
      const isTool = ['tool', 'registerTool'].includes(name) && isServer(j, root, callee.object)
      const method = isTool ? args[0] : extractMcpMethodName(args[0])
      const isCallHandler = name === 'setRequestHandler' && ['call-tool', 'tools/call'].includes(String(method))
      const index = isTool ? args.length - 1 : 1
      if (!(isTool || isCallHandler) || !looksLikeFunction(args[index])) {
        // `handler` stands for a schema that isn't known by its name.
        const looksLikeTool =
          isTool || isCallHandler || /^registerTool/.test(name) || (name === 'setRequestHandler' && method === 'handler') ||
          (name === 'tool' && /Function/.test(args[args.length - 1].type))
        // `monetize` parses the file without its `#!` line.
        const line = (p.node.loc?.start.line ?? 0) + (source.startsWith('#!') ? 1 : 0)
        if (looksLikeTool) notConverted.push(`${name}() (line ${line})`)
        return
      }
      args[index] = buildBilledCall(j, args[index], method)
      changed = true
    })

    if (notConverted.length > 0) ctx.onSkip?.(`these look like tools but are not converted: ${notConverted.join(', ')}`)
    const comment =
      'Checks the API key the client sent (settlegrid-api-key in _meta, or x-api-key over HTTP), runs the tool, then charges the key.'
    return changed ? [{ name: 'billed', comment, params: ['...args'], body: HELPER_BODY }] : undefined
  })
