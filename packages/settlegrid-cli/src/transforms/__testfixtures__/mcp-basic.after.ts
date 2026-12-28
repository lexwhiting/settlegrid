import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'

import { settlegrid } from '@settlegrid/mcp'

const sg = settlegrid.init({
  toolSlug: 'mcp-basic',

  pricing: {
    defaultCostCents: 1
  }
});

// Checks the API key the client sent (settlegrid-api-key in _meta, or x-api-key over HTTP), runs the tool, then charges the key.
function billed<H extends (...args: any[]) => any>(handler: H, options: { method: string }): H {
  return (async (...args: any[]) => {
    const extra = args[args.length - 1]
    return sg.wrap(() => handler(...args), options)({}, {
      metadata: extra?._meta ?? args[0]?.params?._meta,
      headers: extra?.requestInfo?.headers,
    })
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
