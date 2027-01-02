import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const server = new Server({ name: 'mcp-sample', version: '0.0.0' })

server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [] }))

export { server }
