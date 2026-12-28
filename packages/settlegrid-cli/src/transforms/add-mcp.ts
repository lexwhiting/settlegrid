import type { Collection, JSCodeshift } from 'jscodeshift'
import { billedHelper, buildBilledCall, monetize } from './billing.js'
import { extractMcpMethodName, looksLikeFunction } from './shared.js'
import type { Codemod } from './runner.js'

/**
 * The server passes a handler `(request, extra)`, and a tool's callback
 * `(args, extra)` or, for a tool without parameters, `(extra)`.
 */
const HELPER_BODY = `    const extra = args[args.length - 1]
    return sg.wrap(() => handler(...args), options)({}, {
      metadata: extra?._meta ?? args[0]?.params?._meta,
      headers: extra?.requestInfo?.headers,
    })`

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
 * Files without a tool-call handler are returned unchanged.
 */
export const addMcpTransform: Codemod = (source, ctx) =>
  monetize(source, ctx, (j, root) => {
    let changed = false
    root.find(j.CallExpression).forEach((p) => {
      const { callee, arguments: args } = p.node
      if (callee.type !== 'MemberExpression' || callee.property.type !== 'Identifier') return
      if (args.length < 2) return

      const isTool = ['tool', 'registerTool'].includes(callee.property.name) && isServer(j, root, callee.object)
      const method = isTool ? args[0] : extractMcpMethodName(args[0])
      const isCallHandler = callee.property.name === 'setRequestHandler' && ['call-tool', 'tools/call'].includes(String(method))
      if (!isTool && !isCallHandler) return

      const index = isTool ? args.length - 1 : 1
      if (!looksLikeFunction(args[index])) return
      args[index] = buildBilledCall(j, args[index], method)
      changed = true
    })

    return {
      changed,
      helper: billedHelper(
        ctx.filename,
        "Checks the API key the client sent (settlegrid-api-key in _meta, or x-api-key over HTTP), runs the tool, then charges the key.",
        ['...args'],
        HELPER_BODY,
      ),
    }
  })
