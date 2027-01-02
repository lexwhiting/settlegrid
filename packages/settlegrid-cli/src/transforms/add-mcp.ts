import type { ASTPath, CallExpression, JSCodeshift } from 'jscodeshift'
import { buildBilledCall, monetize, usesName } from './billing.js'
import { findMethodCalls, findNewHandlers, keyName } from './routers.js'
import { looksLikeFunction } from './shared.js'
import type { Codemod } from './runner.js'

/** The server passes a handler `(request, extra)`, and a tool's callback `(args, extra)` or, for a tool without parameters,
 * `(extra)`. The key comes from `extra` only: `args` is what the caller entered for the tool. The MCP SDK puts an
 * `AbortSignal` in every `extra`, and no JSON that a caller sends can be one. */
const HELPER_BODY = `    // Only the server's own argument has a signal. Another last argument can be what the caller entered for the tool.
    const { _meta: metadata, requestInfo, signal } = args.slice(-1).find((last) => last?.signal instanceof globalThis.AbortSignal) ?? {}
    const apiKey = [metadata?.['settlegrid-api-key'], metadata?.['x-api-key'], [requestInfo?.headers['x-api-key']].flat()[0]].map((key) => String(key ?? '')).find((key) => key) ?? '' // the one key that is checked and charged
    const outer = running.getStore()
    if (signal && outer?.signal === signal && outer.isRunning && (!apiKey || outer.apiKey === apiKey)) return handler(...args)
    const call = { apiKey, signal, isRunning: true }
    const failed = new Error('the tool reported an error')
    let result/*: any*/
    try {
      return await sg.wrap(async () => {
        result = await running.run(call, async () => handler(...args)).finally(() => { call.isRunning = false })
        // Don't charge for a failed call, or one the client gave up on.
        if (result?.isError || signal?.aborted) throw failed
        return result
      }, options)({}, { metadata: { ...metadata, 'settlegrid-api-key': apiKey } })
    } catch (error) {
      if (error === failed) return result
      throw error
    }`

/** A handler can run a tool that another file registers, and both are billed. So the helpers of all files share the call
 * that is running. A tool that is run with the same request, and the same key or none, leaves the charge to it. The MCP SDK
 * gives each request a `signal` of its own. So one that only starts while another runs is a call of its own. */
const helperSetup = (toolSlug: string) => `  // Shared by all files, so that a call is charged once when its handler runs another billed one.
  const running = ((globalThis/*::  as any*/)[Symbol.for(${JSON.stringify(`settlegrid.running:${toolSlug}`)})] ??= new CallStorage())
`

/** An expression for the name of the tool that `path` registers, which its billing options can use too. The code that gives the
 * name must run once, after the method is looked up and before the other arguments. So what is not a string or a `const` stays
 * where it is, and is kept in a variable. Gives undefined if there is no place to declare one. */
function toolName(j: JSCodeshift, path: ASTPath<CallExpression>) {
  const args = path.node.arguments
  const [first] = args
  if (first.type === 'StringLiteral') return first
  const bindings: ASTPath[] = first.type === 'Identifier' ? (path.scope?.lookup(first.name)?.getBindings()[first.name] ?? []) : []
  const isConst = ({ parent }: ASTPath) => parent.node.type === 'VariableDeclarator' && parent.parent.node.kind === 'const'
  if (bindings.length > 0 && bindings.every(isConst)) return first
  const { type, declarations } = path.parent.node.type === 'VariableDeclarator' ? path.parent.parent.node : path.parent.node // `server.tool(…)`, `return server.tool(…)` or `const x = server.tool(…)`
  const statement = /^(Expression|Return)Statement$/.test(type) ? path.parent : declarations?.length === 1 ? path.parent.parent : undefined
  const body = statement?.parent.node.body
  if (!Array.isArray(body)) return undefined
  const root = j(path.scope.getGlobalScope().path)
  let name = 'toolName'
  for (let i = 2; usesName(j, root, name); i++) name = `toolName${i}`
  body.splice(body.indexOf(statement.node), 0, j.variableDeclaration('let', [j.variableDeclarator(j.identifier(name))]))
  args[0] = j.assignmentExpression('=', j.identifier(name), first as never)
  return j.identifier(name)
}

type Property = { key?: { name?: string; value?: unknown }; computed?: boolean; value?: { type: string } }

/**
 * Bill the tool calls of an MCP server: `server.setRequestHandler(CallToolRequestSchema, handler)`, and, if the file shows
 * that `server` is an `McpServer`, `server.tool(name, …, handler)` and `server.registerTool(name, config, handler)`.
 * Each handler becomes `billed(handler, { method })`. Other requests, such as `tools/list`, stay free: clients send them
 * before any call, without a key. What looks like a tool, but isn't converted, is reported through `ctx.onSkip`.
 */
export const addMcpTransform: Codemod = (source, ctx) =>
  monetize(source, ctx, (j, root) => {
    const calls = findMethodCalls(root.get().node)
    const hasTools = [...calls.values()].some(({ router, method }) => router === 'mcp' && /^(t|registerT)ool$/.test(method ?? ''))
    const [notConverted, renamed]: string[][] = [[], []]
    let [changed, hasCallHandler] = [false, false]
    const skippedLines = source.startsWith('#!') ? 1 : 0 // `monetize` parses the file without its `#!` line
    const report = (node: { loc?: { start: { line: number } } | null }, what: string, list = notConverted) => list.push(`${what} (line ${(node.loc?.start.line ?? 0) + skippedLines})`)
    root.find(j.CallExpression).forEach((p) => {
      const { method = '', router, isTool: [isTool, isFirstTool] = [], functions = [], firstArgument } = calls.get(p.node) ?? {}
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
        const isSchema = firstArgument?.source.startsWith('@modelcontextprotocol/') // A schema of the file's own can have the same name, and be for another request.
        const isCall = (isSchema && firstArgument?.name === 'CallToolRequestSchema') || (first as { value?: unknown }).value === 'tools/call'
        looksLikeTool = isCall || !(isSchema || first.type === 'StringLiteral')
        if (isCall && !hasTools && !hasCallHandler) name = 'call-tool' // Added to `McpServer` tools or to another such handler, it can run those: that would charge a call twice.
        hasCallHandler ||= isCall
      } else if (/^(assign|defineProperty|defineProperties|set)$/.test(method)) {
        looksLikeTool = isFirstTool ?? (hasTools && /\b(callback|handler)\b/.test(j(p).toSource())) // `Object.assign(registered, { handler: run })`
      } else if (method === 'update') {
        const changes = first?.type === 'ObjectExpression' ? (first.properties as Property[]) : [{}] // A registered tool gets a new handler, or changes that the file doesn't spell out.
        const gives = (name: string) => ({ key, computed }: Property) => !!key && !computed && (key.name ?? key.value) === name
        looksLikeTool = changes.some((change) => (change.key && !change.computed ? gives('callback')(change) && !/Literal$/.test(change.value?.type ?? '') : isTool === true))
        if (changes.some(gives('name')) && (isTool ?? hasTools)) report(p.node, 'update()', renamed) // The new name would have to reach `billed()` too.
      }
      const canBill = name && isHandler && !args.some((argument) => argument.type === 'SpreadElement')
      const billedAs = canBill && (name === 'call-tool' ? name : toolName(j, p))
      if (billedAs) {
        args[last] = buildBilledCall(j, args[last], billedAs)
        changed = true
      } else if (looksLikeTool) report(p.node, `${method}()`)
    })
    root.find(j.MemberExpression, { object: { type: 'MemberExpression' } }).forEach(({ node }) => { // `const add = server.registerTool.bind(server)`
      const name = keyName(node.object) ?? ''
      if (/^(apply|bind|call)$/.test(keyName(node) ?? '') && /^(t|registerT)ool$/.test(name)) report(node, name)
    })
    for (const node of findNewHandlers(root.get().node, hasTools)) report(node, 'a new handler') // It is named `callback` before version 1.24 of the MCP SDK.
    if (notConverted.length > 0) ctx.onSkip?.(`these look like tools but are not converted: ${notConverted.join(', ')}`)
    if (renamed.length > 0) ctx.onSkip?.(`these give a tool another name, but its calls stay billed under the name it was registered with: ${renamed.join(', ')}`)
    const comment = 'Checks the API key the client sent (settlegrid-api-key in _meta, or x-api-key over HTTP), runs the tool, then charges the key.'
    return changed ? [{ name: 'billed', comment, params: ['...args'], setup: helperSetup(ctx.toolSlug), body: HELPER_BODY }] : undefined
  })
