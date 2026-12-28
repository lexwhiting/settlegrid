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

type Project = { type?: RepoType; file: string; source: string; dependencies?: Record<string, string> }

/** Convert `source`, run `calls` against it and return what was printed, line by line. */
async function convertAndRun(project: Project, calls: string): Promise<string[]> {
  // Inside the package, so that the project finds the workspace's own dependencies
  const dir = await fsp.mkdtemp(path.join(packageDir, '.tmp-converted-'))
  dirs.push(dir)
  const manifest = {
    name: 'sample',
    type: project.file.endsWith('.ts') ? 'module' : 'commonjs',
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
  await fsp.writeFile(path.join(dir, 'calls.mts'), calls)
  const args = ['--import', 'tsx', '--import', './stand-in.mjs', 'calls.mts']
  const { stdout } = await promisify(execFile)(process.execPath, args, { cwd: dir, timeout: 20_000 })
  return stdout.trim().split('\n')
}

/**
 * Requests every path with a good key, then `/items/7` without one, with a wrong one and with one
 * that has no credit. `request` is a function that the converted file exports.
 */
const callAll = (paths: string[]) => `
import { request } from './app.js'
const call = async (path, key) => {
  // The app's own token must not be taken for the caller's key
  const response = await request(path, { headers: { authorization: 'Bearer app', ...(key && { 'x-api-key': key }) } })
  console.log(path + ' ' + (response.ok ? await response.text() : response.status))
  // Leave time for a charge that should not be made
  await new Promise((done) => setTimeout(done, 50))
}
for (const path of ${JSON.stringify(paths)}) await call(path, 'good')
for (const key of [undefined, 'wrong', 'no-credit']) await call('/items/7', key)
process.exit()
`
const REFUSED = ['/items/7 401', '/items/7 401', '/items/7 402']
const listen = (exported: string) => `const server = app.listen(0, '127.0.0.1')
${exported} async (path, init) => {
  if (!server.listening) await new Promise((done) => server.on('listening', done))
  return fetch('http://127.0.0.1:' + server.address().port + path, init)
}
`

const EXPRESS_ROUTES = `
app.get('/items/:id', async (req, res) => { res.json({ id: req.params.id }) })
const allow = (req, res, next) => next()
function named(req, res) { res.send('named') }
app.get('/named', allow, named)
app.route('/chained').get((req, res) => { res.send('chained') })
app.get('/later', (req, res) => { setTimeout(() => res.send('later'), 5) })
app.get('/then-next', (req, res, next) => { res.send('sent'); next() })
app.get('/throws', async () => { throw new Error('broken') })
app.get('/next-error', (req, res, next) => { next(new Error('broken')) })
app.get('/later-error', (req, res, next) => { setTimeout(() => next(new Error('broken')), 5) })
app.get('/later-on', (req, res, next) => { setImmediate(next) })
app.get('/falls-through', (req, res, next) => { next() })
app.get('/not-found', (req, res) => { res.status(404).end() })
app.get('/no-file', (req, res) => { res.sendFile('/no/such/file') })
app.all('/then-next', (req, res) => {})
app.use(['/falls-through', '/later-on'], (req, res) => { res.send('fell through') })
app.use('/then-next', () => {})
app.use((error, req, res, next) => { res.status(500).end() })
`
const EXPRESS_CHARGED = { '/items/7': '{"id":"7"}', '/named': 'named', '/chained': 'chained', '/later': 'later', '/then-next': 'sent' }
// A handler that fails, answers with an error or passes the request on, at once or later, is not charged
const EXPRESS_FREE = { '/throws': '500', '/next-error': '500', '/later-error': '500', '/later-on': 'fell through', '/falls-through': 'fell through', '/not-found': '404', '/no-file': '500' }

/** What `callAll` prints when only the routes in `charged` are charged. */
const printed = (charged: Record<string, string>, free: Record<string, string>) => [
  ...Object.keys(charged).map((route) => `charged get:${route.replace('7', ':id')} 1`),
  ...Object.entries({ ...charged, ...free }).map((answer) => answer.join(' ')),
  ...REFUSED,
]

describe('converted REST projects', () => {
  // The reply can be sent before the charge is made, so the lines are compared in sorted order
  const check = async (project: Project, charged: Record<string, string>, free: Record<string, string>) => {
    const calls = callAll(Object.keys({ ...charged, ...free }))
    expect((await convertAndRun(project, calls)).sort()).toEqual(printed(charged, free).sort())
  }

  it.each([
    ['TypeScript, ES modules', 'app.ts', "import express from 'express'\n", 'export const request ='],
    ['JavaScript, CommonJS', 'app.js', "#!/usr/bin/env node\n'use strict'\nconst express = require('express')\n", 'exports.request ='],
  ])('express (%s): charges an answered call, refuses one without a valid key', async (_name, file, start, exported) => {
    const source = `${start}const app = express()\n${EXPRESS_ROUTES}${listen(exported)}`
    await check({ file, source }, EXPRESS_CHARGED, EXPRESS_FREE)
  }, 30_000)

  it('fastify: charges an answered call, refuses one without a valid key', async () => {
    const source = `import Fastify from 'fastify'
const app = Fastify()
app.decorate('greeting', 'hello')
app.get('/items/:id', { schema: {} }, async (request) => ({ id: request.params.id }))
app.get('/instance', async function () { return this.greeting })
app.get('/later', function (request, reply) { setTimeout(() => reply.send(this.greeting), 5) })
app.get('/returns-value', () => ({ a: 1 }))
app.get('/empty', async () => {})
app.get('/not-found', (request, reply) => { reply.callNotFound() })
app.get('/unsendable', { schema: { response: { 200: { type: 'object', required: ['a'], properties: { a: {} } } } } }, async () => ({}))
app.get('/throws', async () => { throw new Error('broken') })
app.get('/sends-error', (request, reply) => { reply.send(new Error('broken')) })
app.get('/later-error', (request, reply) => { setTimeout(() => reply.send(new Error('broken')), 5) })
const url = await app.listen({ port: 0, host: '127.0.0.1' })
export const request = (path, init) => fetch(url + path, init)
`
    await check(
      { file: 'app.ts', source },
      { '/items/7': '{"id":"7"}', '/instance': 'hello', '/later': 'hello', '/returns-value': '{"a":1}', '/empty': '' },
      { '/throws': '500', '/sends-error': '500', '/later-error': '500', '/not-found': '404', '/unsendable': '500' },
    )
  }, 30_000)

  it('hono: charges an answered call, refuses one without a valid key', async () => {
    const source = `import { Hono } from 'hono'
const app = new Hono()
app.get('/items/:id', async (c) => c.json({ id: c.req.param('id') }))
app.get('/throws', async () => { throw new Error('broken') })
app.get('/not-found', (c) => c.text('none', 404))
app.get('/nothing', async () => {})
app.get('/passed-on', (c, next) => next())
app.get('/passed-on', (c) => c.text('passed on'), (c) => c.text('unused'))
app.onError((error, c) => c.text('failed', 500))
export const request = (path, init) => app.request(path, init)
`
    await check({ file: 'app.ts', source }, { '/items/7': '{"id":"7"}' }, { '/throws': '500', '/not-found': '404', '/nothing': '404', '/passed-on': 'passed on' })
  }, 30_000)

  // Koa is not installed in this repo: this calls the handler the way @koa/router does.
  it('koa: charges an answered call, refuses one without a valid key', async () => {
    const source = `import type Router from '@koa/router'
const routes = {}
const register = (router: Router) => {
  router.get('/items/:id', async (ctx) => { ctx.body = { id: ctx.params.id } })
  router.get('/throws', async () => { throw new Error('broken') })
  router.get('/not-found', (ctx) => { ctx.status = 404 })
  router.get('/passed-on', (ctx, next) => next())
  router.get('/after-next', async (ctx, next) => { await next(); ctx.body = 'mine' })
}
register({ get: (path, handler) => { routes[path.replace(':id', '7')] = handler } })
export const request = async (path, { headers }) => {
  const ctx = { status: 200, params: { id: '7' }, headers }
  await routes[path](ctx, async () => { ctx.body = 'passed on' }).catch(() => { ctx.status = 500 })
  return new Response(JSON.stringify(ctx.body), { status: ctx.status })
}
`
    await check({ file: 'app.ts', source }, { '/items/7': '{"id":"7"}', '/after-next': '"mine"' }, { '/throws': '500', '/not-found': '404', '/passed-on': '"passed on"' })
  }, 30_000)

  it('two frameworks in one file: each route gets the code for its own framework', async () => {
    const source = `import express from 'express'
import { Hono } from 'hono'
const app = express()
const pages = new Hono()
app.get('/items/:id', (req, res) => { res.json({ id: req.params.id }) })
pages.get('/hono', (c) => c.text('hono'))
${listen('const viaExpress =')}
export const request = (path, init) => path === '/hono' ? pages.request(path, init) : viaExpress(path, init)
`
    await check({ file: 'app.ts', source }, { '/items/7': '{"id":"7"}', '/hono': 'hono' }, {})
  }, 30_000)
})

describe('converted MCP servers', () => {
  const SERVER = `import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
const server = new Server({ name: 'x', version: '1.0.0' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }))
server.setRequestHandler(CallToolRequestSchema, async (request) => ({ content: [{ type: 'text', text: 'echo ' + request.params.arguments.text }], isError: request.params.arguments.text === 'fail' }))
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
    const failing = "const failed = await client.callTool({ name: 'echo', arguments: { text: 'fail' }, _meta: { 'settlegrid-api-key': 'good' } })\nconsole.log(failed.isError, failed.content[0].text)\nprocess.exit()"
    const output = await convertAndRun({ type: 'mcp-server', file: 'server.ts', source: SERVER }, calls.replace('process.exit()', failing))
    // A tool that reports an error is not charged
    expect(output).toEqual(['echo', 'charged call-tool 1', 'echo hi', 'refused', 'refused', 'refused', 'true echo fail'])
  }, 30_000)

  it('Server over HTTP: takes the key from the x-api-key header', async () => {
    const output = await convertAndRun({ type: 'mcp-server', file: 'server.ts', source: SERVER }, `
import { createServer } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import server from './server.js'
const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
await server.connect(transport)
const http = createServer((req, res) => transport.handleRequest(req, res)).listen(0, '127.0.0.1', async () => {
  const response = await fetch('http://127.0.0.1:' + http.address().port, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer app', 'x-api-key': 'good' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } }),
  })
  console.log((await response.json()).result.content[0].text)
  process.exit()
})
`)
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
class Tools {
  constructor(private server: McpServer) {}
  tool(name: string, handler: () => any) { this.server.tool(name, handler) }
}
new Tools(app).tool('ping', async () => ({ content: [{ type: 'text', text: 'pong' }] }))
export default app
`,
    }, calls)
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
    }, `
import { EchoTool } from './tool.js'
const tool = new EchoTool()
for (const settlegridKey of ['good', undefined, 'wrong', 'no-credit']) {
  console.log(await tool.invoke({ text: 'hi' }, { configurable: { settlegridKey } }).catch(() => 'refused'))
}
`)
    expect(output).toEqual(['charged echo 1', 'echo hi', 'refused', 'refused', 'refused'])
  }, 30_000)
})
