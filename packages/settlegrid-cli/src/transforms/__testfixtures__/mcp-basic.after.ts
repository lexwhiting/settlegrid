import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'

import { AsyncLocalStorage as CallStorage } from 'node:async_hooks'
import { settlegrid } from '@settlegrid/mcp'

const sg = settlegrid.init({
  toolSlug: 'mcp-basic',

  pricing: {
    defaultCostCents: 1
  }
});

// Checks the API key the client sent (settlegrid-api-key in _meta, or x-api-key over HTTP), runs the tool, then charges the key.
function billed<H extends (...args: any[]) => any>(handler: H, options: { method: string }): H {
  // Shared by all files, so that a call is charged once when its handler runs another billed one.
  const running = ((globalThis as any)[Symbol.for("settlegrid.running:mcp-basic")] ??= new CallStorage())
  return (async (...args: any[]) => {
    // Only the server's own argument has a signal. Another last argument can be what the caller entered for the tool.
    const { _meta: metadata, requestInfo, signal } = args.slice(-1).find((last) => last?.signal instanceof globalThis.AbortSignal) ?? {}
    const apiKey = [metadata?.['settlegrid-api-key'], metadata?.['x-api-key'], [requestInfo?.headers['x-api-key']].flat()[0]].map((key) => String(key ?? '')).find((key) => key) ?? '' // the one key that is checked and charged
    const outer = running.getStore()
    if (signal && outer?.signal === signal && outer.isRunning && (!apiKey || outer.apiKey === apiKey)) return handler(...args)
    const call = { apiKey, signal, isRunning: true }
    const failed = new Error('the tool reported an error')
    let result: any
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
    }
  }) as H
}

const server = new Server(
  { name: 'mcp-basic', version: '0.0.0' },
  { capabilities: { tools: {} } },
)

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: [] }
})

server.setRequestHandler(CallToolRequestSchema, billed(async (req) => {
  return { content: [{ type: 'text', text: 'ok' }] }
}, {
  method: 'call-tool'
}))

export { server }
