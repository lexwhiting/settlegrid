import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'

import { settlegrid } from '@settlegrid/mcp'

const sg = settlegrid.init({
  toolSlug: 'mcp-multi-handler',

  pricing: {
    defaultCostCents: 1
  }
});

// Checks the API key the client sent (settlegrid-api-key in _meta, or x-api-key over HTTP), runs the tool, then charges the key.
function billed<H extends (...args: any[]) => any>(handler: H, options: { method: string }): H {
  return (async (...args: any[]) => {
    const extra = args[args.length - 1]
    const failed = new Error('the tool reported an error')
    let result: any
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
    }
  }) as H
}

const server = new Server(
  { name: 'mcp-multi', version: '0.0.0' },
  { capabilities: { tools: {}, resources: {} } },
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
server.setRequestHandler(CallToolRequestSchema, billed(async (req) => {
  return { content: [{ type: 'text', text: 'call' }] }
}, {
  method: 'call-tool'
}))
server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }))
server.setRequestHandler(ReadResourceRequestSchema, async (req) => ({ contents: [] }))

export { server }
