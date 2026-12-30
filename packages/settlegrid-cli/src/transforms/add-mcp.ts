import type { ASTPath, CallExpression, JSCodeshift, MemberExpression } from 'jscodeshift'
import { buildBilledCall, monetize, usesName } from './billing.js'
import { findMethodCalls } from './routers.js'
import { looksLikeFunction } from './shared.js'
import type { Codemod } from './runner.js'

/**
 * The server passes a handler `(request, extra)`, and a tool's callback
 * `(args, extra)` or, for a tool without parameters, `(extra)`.
 */
const HELPER_BODY = `    const extra = args[args.length - 1]
    const metadata = extra?._meta ?? args[0]?.params?._meta
    const header = extra?.requestInfo?.headers['x-api-key']
    const apiKey = metadata?.['settlegrid-api-key'] ?? metadata?.['x-api-key'] ?? header
    const outer = running.getStore()
    if (outer?.isRunning && outer.apiKey === (apiKey ?? outer.apiKey) && outer.request === (extra?.requestInfo ?? outer.request)) return handler(...args)
    const call = { apiKey, request: extra?.requestInfo, isRunning: true }
    const failed = new Error('the tool reported an error')
    let result/*: any*/
    try {
      return await sg.wrap(async () => {
        result = await running.run(call, async () => handler(...args)).finally(() => { call.isRunning = false })
        // Don't charge for a failed call, or one the client gave up on.
        if (result?.isError || extra?.signal?.aborted) throw failed
        return result
      }, options)({}, {
        metadata,
        headers: { 'x-api-key': header },
      })
    } catch (error) {
      if (error === failed) return result
      throw error
    }`

/**
 * A handler can run a tool that another file registers, and both are billed. So the helpers of all files share
 * the call that is running, and one that is run by it, with the same key or none, leaves the charge to it. A request
 * over HTTP is a call of its own: the server that takes it may have been started by a running handler.
 */
const helperSetup = (toolSlug: string) => `  // Shared by all files, so that a call is charged once when its handler runs another billed one.
  const running = ((globalThis/*::  as any*/)[Symbol.for(${JSON.stringify(`settlegrid.running:${toolSlug}`)})] ??= new CallStorage())
`

/**
 * An expression for the name of the tool that `path` registers, which its billing options can use too. The code that
 * gives the name must run once, and before the other arguments. So what is not a string or a `const` moves into a
 * `const` before the statement. Gives undefined if there is no place for one.
 */
function toolName(j: JSCodeshift, path: ASTPath<CallExpression>) {
  const args = path.node.arguments
  const [first] = args
  if (first.type === 'StringLiteral') return first
  const bindings: ASTPath[] = first.type === 'Identifier' ? (path.scope?.lookup(first.name)?.getBindings()[first.name] ?? []) : []
  const isConst = ({ parent }: ASTPath) => parent.node.type === 'VariableDeclarator' && parent.parent.node.kind === 'const'
  if (bindings.length > 0 && bindings.every(isConst)) return first

  // `server.tool(…)`, `return server.tool(…)` or `const x = server.tool(…)`, on a server that is found without running other code
  const { type, declarations } = path.parent.node.type === 'VariableDeclarator' ? path.parent.parent.node : path.parent.node
  const statement = /^(Expression|Return)Statement$/.test(type) ? path.parent : declarations?.length === 1 ? path.parent.parent : undefined
  const body = statement?.parent.node.body
  if (!Array.isArray(body) || !/^(this\.)?[\w$]+!?\.\w+$/.test(j(path.node.callee).toSource())) return undefined
  const root = j(path.scope.getGlobalScope().path)
  let name = 'toolName'
  for (let i = 2; usesName(j, root, name); i++) name = `toolName${i}`
  body.splice(body.indexOf(statement.node), 0, j.variableDeclaration('const', [j.variableDeclarator(j.identifier(name), first as never)]))
  args[0] = j.identifier(name)
  return j.identifier(name)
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

      let name: 'call-tool' | 'of the tool' | undefined
      let looksLikeTool = method === 'registerToolTask'
      if (method === 'tool' || method === 'registerTool') {
        looksLikeTool = router === 'mcp' || (router === undefined && ((last > 0 && functions[last] !== false) || first?.type === 'SpreadElement'))
        if (router === 'mcp') name = 'of the tool'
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

      const canBill = name && isHandler && !args.some((argument) => argument.type === 'SpreadElement')
      const billedAs = canBill && (name === 'call-tool' ? name : toolName(j, p))
      if (billedAs) {
        args[last] = buildBilledCall(j, args[last], billedAs)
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
    return changed ? [{ name: 'billed', comment, params: ['...args'], setup: helperSetup(ctx.toolSlug), body: HELPER_BODY }] : undefined
  })
