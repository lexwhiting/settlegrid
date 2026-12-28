import { afterEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { RepoType } from '../detect/index.js'
import { runTransform } from './runner.js'

// Converts small projects with `runTransform`, then runs each one in its own process and calls it.
// SettleGrid's API is replaced by a stand-in inside that process; nothing leaves the machine.

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const STAND_IN = `
const real = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const { hostname, pathname } = new URL(String(url))
  if (hostname === '127.0.0.1') return real(url, init)
  if (pathname.endsWith('/validate-key')) {
    const balanceCents = { good: 100, 'no-credit': 0 }[JSON.parse(init.body).apiKey]
    return Response.json(balanceCents === undefined
      ? { valid: false }
      : { valid: true, consumerId: 'c', toolId: 't', keyId: 'k', balanceCents })
  }
  if (pathname.endsWith('/meter')) {
    const { method, costCents } = JSON.parse(init.body)
    console.log('charged ' + method + ' ' + costCents)
    return Response.json({ success: true, invocationId: 'i', costCents, remainingBalanceCents: 1 })
  }
  return Response.json({})
}
`

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fsp.rm(dir, { recursive: true, force: true })
})

/** Convert `source`, run `calls` against it and return what was printed, line by line. */
async function convertAndRun(project: {
  type?: RepoType
  file: string
  source: string
  calls: string
  dependencies?: Record<string, string>
}): Promise<string[]> {
  // Inside the package, so that the project finds the workspace's own dependencies
  const dir = await fsp.mkdtemp(path.join(packageDir, '.tmp-converted-'))
  dirs.push(dir)
  const manifest = {
    name: 'sample',
    type: project.file.endsWith('.ts') ? 'module' : 'commonjs',
    dependencies: project.dependencies ?? {},
  }
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify(manifest))
  await fsp.writeFile(path.join(dir, project.file), project.source)
  const { changedFiles } = await runTransform({
    rootDir: dir,
    detect: { type: project.type ?? 'rest-api', confidence: 1, language: 'ts', entryPoints: [], reasons: [] },
    dryRun: false,
  })
  expect(changedFiles.map((file) => file.path)).toEqual([project.file])

  await fsp.writeFile(path.join(dir, 'stand-in.mjs'), STAND_IN)
  await fsp.writeFile(path.join(dir, 'calls.mts'), project.calls)
  const args = ['--import', 'tsx', '--import', './stand-in.mjs', 'calls.mts']
  const { stdout } = await promisify(execFile)(process.execPath, args, { cwd: dir, timeout: 20_000 })
  return stdout.trim().split('\n')
}

/** Calls a route with a good key, no key, a wrong key and a key without credit. */
const REFUSALS = "for (const key of [undefined, 'wrong', 'no-credit']) await call('/items/7', key)\n"
const REFUSED = ['401', '401', '402']

const EXPRESS_CALLS = `
import app from './app.js'
const server = app.listen(0, '127.0.0.1', async () => {
  const call = async (path, key) => {
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, { headers: key ? { 'x-api-key': key } : {} })
    console.log(response.ok ? await response.text() : response.status)
  }
  for (const path of ['/items/7', '/named', '/chained', '/throws', '/next-error', '/falls-through']) await call(path, 'good')
  ${REFUSALS}
  process.exit()
})
`
const EXPRESS_ROUTES = `
app.get('/items/:id', async (req, res) => { res.json({ id: req.params.id }) })
const allow = (req, res, next) => next()
function named(req, res) { res.send('named') }
app.get('/named', allow, named)
app.route('/chained').get((req, res) => { res.send('chained') })
app.get('/throws', async () => { throw new Error('broken') })
app.get('/next-error', (req, res, next) => { next(new Error('broken')) })
app.get('/falls-through', (req, res, next) => { next() })
app.use('/falls-through', (req, res) => { res.send('fell through') })
app.use((error, req, res, next) => { res.status(500).end() })
`
const EXPRESS_OUTPUT = [
  'charged get:/items/:id 1', '{"id":"7"}',
  'charged get:/named 1', 'named',
  'charged get:/chained 1', 'chained',
  // A handler that fails or passes the request on is not charged
  '500', '500', 'fell through',
  ...REFUSED,
]

describe('converted REST projects', () => {
  // The reply is sent before the charge is made, so the two lines can come in either order
  it.each([
    ['TypeScript, ES modules', 'app.ts', "import express from 'express'\n", 'export default app\n'],
    ['JavaScript, CommonJS', 'app.js', "#!/usr/bin/env node\n'use strict'\nconst express = require('express')\n", 'module.exports = app\n'],
  ])('express (%s): answers and charges a call with a key, refuses the rest', async (_name, file, start, end) => {
    const source = `${start}const app = express()\n${EXPRESS_ROUTES}${end}`
    const output = await convertAndRun({ file, source, calls: EXPRESS_CALLS })
    expect([...output].sort()).toEqual([...EXPRESS_OUTPUT].sort())
  }, 30_000)

  it('hono: answers and charges a call with a key, refuses the rest', async () => {
    const output = await convertAndRun({
      file: 'app.ts',
      source: `import { Hono } from 'hono'
const app = new Hono()
app.get('/items/:id', async (c) => c.json({ id: c.req.param('id') }))
app.get('/throws', async () => { throw new Error('broken') })
app.onError((error, c) => c.text('failed', 500))
export default app
`,
      calls: `
import app from './app.js'
const call = async (path, key) => {
  const response = await app.request(path, { headers: key ? { 'x-api-key': key } : {} })
  console.log(response.ok ? await response.text() : response.status)
}
await call('/items/7', 'good')
await call('/throws', 'good')
${REFUSALS}`,
    })
    expect(output).toEqual(['charged get:/items/:id 1', '{"id":"7"}', '500', ...REFUSED])
  }, 30_000)

  // Fastify and Koa are not installed in this repo: these call the handler the way each framework does.
  it('fastify: answers and charges a call with a key, refuses the rest', async () => {
    const output = await convertAndRun({
      file: 'app.ts',
      dependencies: { fastify: '^5.0.0' },
      source: `export default (fastify) => {
  fastify.get('/items/:id', { schema: {} }, async (request) => ({ id: request.params.id }))
  fastify.get('/reply', (request, reply) => { reply.send('sent') })
  fastify.get('/throws', async () => { throw new Error('broken') })
}
`,
      calls: `
import register from './app.js'
const routes = {}
register({ get: (path, ...rest) => { routes[path.replace(':id', '7')] = rest.at(-1) } })
const call = async (route, key) => {
  let status = 200
  const reply = { code: (code) => { status = code; return reply }, send: (body) => { reply.body = body; return reply } }
  try {
    const result = await routes[route]({ params: { id: '7' }, headers: key ? { 'x-api-key': key } : {} }, reply)
    console.log(status === 200 ? JSON.stringify(result === reply ? reply.body : result) : status)
  } catch (error) { console.log(error.message) }
}
for (const route of ['/items/7', '/reply', '/throws']) await call(route, 'good')
${REFUSALS}`,
    })
    expect(output).toEqual([
      'charged get:/items/:id 1', '{"id":"7"}', 'charged get:/reply 1', '"sent"', 'broken', ...REFUSED,
    ])
  }, 30_000)

  it('koa: answers and charges a call with a key, refuses the rest', async () => {
    const output = await convertAndRun({
      file: 'app.ts',
      dependencies: { koa: '^3.0.0', '@koa/router': '^14.0.0' },
      source: `export default (router) => {
  router.get('/items/:id', async (ctx) => { ctx.body = { id: ctx.params.id } })
  router.get('/throws', async () => { throw new Error('broken') })
}
`,
      calls: `
import register from './app.js'
const routes = {}
register({ get: (path, handler) => { routes[path.replace(':id', '7')] = handler } })
const call = async (route, key) => {
  const ctx = { status: 200, params: { id: '7' }, headers: key ? { 'x-api-key': key } : {} }
  try {
    await routes[route](ctx, async () => {})
    console.log(ctx.status === 200 ? JSON.stringify(ctx.body) : ctx.status)
  } catch (error) { console.log(error.message) }
}
for (const route of ['/items/7', '/throws']) await call(route, 'good')
${REFUSALS}`,
    })
    expect(output).toEqual(['charged get:/items/:id 1', '{"id":"7"}', 'broken', ...REFUSED])
  }, 30_000)
})

describe('converted MCP servers', () => {
  const SERVER = `import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
const server = new Server({ name: 'x', version: '1.0.0' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }))
server.setRequestHandler(CallToolRequestSchema, async (request) => ({ content: [{ type: 'text', text: 'echo ' + request.params.arguments.text }] }))
export default server
`
  const calls = `
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import server from './server.js'
const [near, far] = InMemoryTransport.createLinkedPair()
const client = new Client({ name: 'test', version: '1.0.0' })
await Promise.all([server.connect(far), client.connect(near)])
console.log((await client.listTools()).tools.map((tool) => tool.name).join())
for (const { name } of (await client.listTools()).tools) {
  for (const key of ['good', undefined, 'wrong', 'no-credit']) {
    const _meta = key ? { 'settlegrid-api-key': key } : undefined
    const result = await client.callTool({ name, arguments: { text: 'hi' }, _meta }).catch(() => ({ isError: true }))
    console.log(result.isError ? 'refused' : result.content[0].text)
  }
}
process.exit()
`

  it('Server: bills tools/call and leaves tools/list free', async () => {
    const output = await convertAndRun({
      type: 'mcp-server',
      file: 'server.ts',
      source: SERVER,
      calls,
    })
    expect(output).toEqual(['echo', 'charged call-tool 1', 'echo hi', 'refused', 'refused', 'refused'])
  }, 30_000)

  it('Server over HTTP: takes the key from the x-api-key header', async () => {
    const output = await convertAndRun({
      type: 'mcp-server',
      file: 'server.ts',
      source: SERVER,
      calls: `
import { createServer } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import server from './server.js'
const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
await server.connect(transport)
const http = createServer((req, res) => transport.handleRequest(req, res)).listen(0, '127.0.0.1', async () => {
  const response = await fetch('http://127.0.0.1:' + http.address().port, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-api-key': 'good' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } }),
  })
  console.log((await response.json()).result.content[0].text)
  process.exit()
})
`,
    })
    expect(output).toEqual(['charged call-tool 1', 'echo hi'])
  }, 30_000)

  it('McpServer: bills registerTool() and tool() callbacks under the name of the tool', async () => {
    const output = await convertAndRun({
      type: 'mcp-server',
      file: 'server.ts',
      source: `import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
const app = new McpServer({ name: 'x', version: '1.0.0' })
app.registerTool('echo', { inputSchema: { text: z.string() } }, async ({ text }) => ({ content: [{ type: 'text', text: 'echo ' + text }] }))
app.tool('ping', async () => ({ content: [{ type: 'text', text: 'pong' }] }))
export default app
`,
      calls,
    })
    expect(output).toEqual([
      'echo,ping',
      'charged echo 1', 'echo hi', 'refused', 'refused', 'refused',
      'charged ping 1', 'pong', 'refused', 'refused', 'refused',
    ])
  }, 30_000)
})

describe('converted LangChain tools', () => {
  it.each([
    ['_call', 'StructuredTool', 'schema = z.object({ text: z.string() })'],
    ['invoke', 'Tool', ''],
  ])('%s: charges the key in configurable.settlegridKey, refuses the rest', async (method, base, schema) => {
    const output = await convertAndRun({
      type: 'langchain-tool',
      file: 'tool.ts',
      source: `import { ${base} } from '@langchain/core/tools'
import { z } from 'zod'
export class EchoTool extends ${base} {
  name = 'echo'
  description = 'd'
  ${schema}
  async ${method}(input) { return 'echo ' + input.text }
}
`,
      calls: `
import { EchoTool } from './tool.js'
const tool = new EchoTool()
for (const settlegridKey of ['good', undefined, 'wrong', 'no-credit']) {
  console.log(await tool.invoke({ text: 'hi' }, { configurable: { settlegridKey } }).catch(() => 'refused'))
}
`,
    })
    expect(output).toEqual(['charged echo 1', 'echo hi', 'refused', 'refused', 'refused'])
  }, 30_000)
})
