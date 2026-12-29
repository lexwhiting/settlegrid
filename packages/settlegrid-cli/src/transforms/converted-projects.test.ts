import { describe, expect, it, onTestFinished } from 'vitest'
import { execFile } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { RepoType } from '../detect/index.js'
import { runTransform } from './runner.js'

// Converts small projects with `runTransform`, then runs each one in its own process and calls it.
// SettleGrid's API is replaced by a stand-in inside that process, which prints the charges it is asked for.
// What a charge does to the balances is tested in apps/web (sdk-general-credit.integration.test.ts).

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
    console.log('metered ' + method + ' ' + costCents)
    return Response.json({ success: true, invocationId: 'i', costCents, remainingBalanceCents: 1 })
  }
  return Response.json({})
}
`

type Project = { type?: RepoType; file: string; source: string; dependencies?: Record<string, string> }
/** Convert `source`, run `calls` against it and return what was printed, line by line. */
async function convertAndRun(project: Project, calls: string): Promise<string[]> {
  // Inside the package, so that the project finds the workspace's own dependencies
  const dir = await fsp.mkdtemp(path.join(packageDir, '.tmp-converted-'))
  onTestFinished(() => fsp.rm(dir, { recursive: true, force: true }))
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'sample', type: project.file.endsWith('.ts') ? 'module' : 'commonjs' }))
  await fsp.writeFile(path.join(dir, project.file), project.source)
  const detect = { type: project.type ?? 'rest-api', confidence: 1, language: 'ts' as const, entryPoints: [], reasons: [] }
  const { changedFiles } = await runTransform({ rootDir: dir, detect, dryRun: false })
  expect(changedFiles.map((file) => file.path)).toEqual([project.file])

  await fsp.writeFile(path.join(dir, 'stand-in.mjs'), STAND_IN)
  await fsp.writeFile(path.join(dir, 'calls.mts'), calls)
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--import', './stand-in.mjs', 'calls.mts'], { cwd: dir, timeout: 20_000 })
  return stdout.trim().split('\n')
}

/**
 * Requests every path with a good key, then `/items/7` and `alsoRefused` without one, with a wrong one
 * and with one that has no credit. `request` is a function that the converted file exports.
 */
const callAll = (paths: string[], alsoRefused: string[]) => `
import { request } from './app.js'
const call = async (path, key) => {
  // The app's own token must not be taken for the caller's key
  const response = await request(path, { headers: { authorization: 'Bearer app', connection: 'close', ...(key && { 'x-api-key': key }) } }).catch(() => new Response('cut off'))
  console.log(path + ' ' + (response.ok ? await response.text().catch(() => 'cut off') : response.status))
  await new Promise((done) => setTimeout(done, 50)) // time for a charge that should not be made
}
for (const path of ${JSON.stringify(paths)}) await call(path, 'good')
for (const path of ['/items/7', ...${JSON.stringify(alsoRefused)}]) for (const key of [undefined, 'wrong', 'no-credit']) await call(path, key)
process.exit()
`
const listen = (exported: string) => `const server = app.listen(0, '127.0.0.1')
${exported} async (path, init) => {
  if (!server.listening) await new Promise((done) => server.on('listening', done))
  return fetch('http://127.0.0.1:' + server.address().port + path, init)
}
`

const EXPRESS_ROUTES = `
app.get('/items/:id', async (req, res) => { res.json({ id: req.params.id }) })
function named(req, res) { res.send('named') }
app.get('/named', (req, res, next) => next(), named)
app.route('/chained').get((req, res) => { res.send('chained') })
app.get('/later', (req, res) => { setTimeout(() => res.send('later'), 5) })
app.get('/then-next', (req, res, next) => { res.send('sent'); next() })
app.get('/throws', async () => { throw new Error('broken') })
app.get('/next-error', (req, res, next) => { next(new Error('broken')) })
app.get('/later-error', (req, res, next) => { setTimeout(() => next(new Error('broken')), 5) })
app.get('/then-route', (req, res, next) => { res.send('sent'); next('route') })
const inner = express.Router()
inner.get('/nested', (req, res) => { res.send('once') })
app.get('/nested', inner)
app.get('/later-on', (req, res, next) => { setImmediate(next) })
app.get('/not-found', (req, res) => { res.status(404).end() })
const handlers = { onError: (error, req, res, next) => { res.end('mine') } }
app.get('/own-error', (req, res, next) => { next(new Error('broken')) }, handlers.onError)
app.get(['/no-file', '/handled-file'], (req, res) => { res.sendFile('/no/such/file') })
app.all('/then-next', (req, res) => {})
app.use(['/flushed', '/cut-off'], (req, res, next) => { res.flushHeaders(); next() })
app.use('/headed', (req, res, next) => { res.writeHead(200); next() })
app.get(['/prepares', '/prepares-cut'], (req, res, next) => { res.writeHead(200); next() })
app.use('/prepares-cut', (req, res) => { res.destroy() })
app.use(['/answered', '/ends-again'], (req, res, next) => { res.end('by middleware'); next() })
app.get('/ends-again', (req, res, next) => { res.end(); next() })
app.get('/fails-to-write', (req, res, next) => { try { res.write({}) } catch { next() } })
app.get('/cut-off', (req, res) => { res.write('paid'); setTimeout(() => res.destroy(), 5) })
app.get(['/falls-through', '/headed', '/answered', '/flushed'], (req, res, next) => { next() })
app.get('/flushed', (req, res) => { res.end('paid') })
app.use(['/falls-through', '/later-on', '/headed', '/prepares', '/fails-to-write'], (req, res) => { res.end('fell through') })
app.use(['/then-next', '/then-route', '/answered', '/ends-again'], () => {})
app.use((error, req, res, next) => { res.headersSent ? next(error) : res.status(req.path === '/handled-file' ? 200 : 500).end('handled') })
`
const EXPRESS_CHARGED = { '/items/7': '{"id":"7"}', '/named': 'named', '/chained': 'chained', '/later': 'later', '/then-next': 'sent', '/then-route': 'sent', '/nested': 'once', '/flushed': 'paid', '/cut-off': 'cut off' }
// A handler that fails, answers with an error or passes the request on, at once or later, is not charged
const EXPRESS_FREE = { '/throws': '500', '/next-error': '500', '/later-error': '500', '/later-on': 'fell through', '/falls-through': 'fell through', '/headed': 'fell through', '/prepares': 'fell through', '/prepares-cut': 'cut off', '/answered': 'by middleware', '/ends-again': 'by middleware', '/fails-to-write': 'fell through', '/not-found': '404', '/own-error': 'mine', '/handled-file': 'handled', '/no-file': '500' }

/** What `callAll` prints when only the routes in `charged` are charged. */
const printed = (charged: Record<string, string>, free: Record<string, string>) => [
  ...Object.keys(charged).map((route) => `metered get:${route.replace('7', ':id').replace(/\/api|\?.*/, '')} 1`),
  ...Object.entries({ ...charged, ...free }).map((answer) => answer.join(' ')),
  ...['/items/7 401', '/items/7 401', '/items/7 402'],
]

describe('converted REST projects', () => {
  // The reply can be sent before the charge is made, so the lines are compared in sorted order
  const check = async (project: Project, charged: Record<string, string>, free: Record<string, string>, cutOff: string[] = []) => {
    const calls = callAll(Object.keys({ ...charged, ...free }), cutOff)
    const refused = cutOff.flatMap((route) => Array(3).fill(`${route} cut off`))
    expect((await convertAndRun(project, calls)).sort()).toEqual([...printed(charged, free), ...refused].sort())
  }

  it.each([
    ['TypeScript, ES modules', 'app.ts', "import express from 'express'\n", 'export const request ='],
    ['JavaScript, CommonJS', 'app.js', "#!/usr/bin/env node\n'use strict'\nconst express = require('express')\n", 'exports.request ='],
  ])('express (%s): charges an answered call, refuses one without a valid key', async (_name, file, start, exported) => {
    const source = `${start}const app = express()\n${EXPRESS_ROUTES}${listen(exported)}`
    await check({ file, source }, EXPRESS_CHARGED, EXPRESS_FREE, ['/flushed'])
  }, 30_000)

  it('fastify: charges an answered call, refuses one without a valid key', async () => {
    const source = `import Fastify from 'fastify'
import { Readable } from 'node:stream'
const app = Fastify()
app.decorate('greeting', 'hello')
app.get('/items/:id', { schema: {} }, async (request) => ({ id: request.params.id }))
app.get('/instance', async function () { return this.greeting })
app.get('/later', function (request, reply) { setTimeout(() => reply.send(this.greeting), 5) })
app.get('/returns-value', () => ({ a: 1 }))
app.get('/empty', async () => {})
app.get('/lamp', async () => ({ on: true }))
app.get('/not-found', (request, reply) => { reply.callNotFound() })
app.get('/unsendable', { schema: { response: { 200: { type: 'object', required: ['a'], properties: { a: {} } } } } }, async () => ({}))
app.get('/throws', async () => { throw new Error('broken') })
app.get('/sends-error', (request, reply) => { reply.send(new Error('broken')) })
app.get('/later-error', (request, reply) => { setTimeout(() => reply.send(new Error('broken')), 5) })
app.get('/prepares-cut', (request, reply) => { reply.hijack(); reply.raw.writeHead(200); try { reply.raw.write({}) } catch { reply.raw.destroy() } })
app.get('/stream', (request, reply) => reply.send(Readable.from(['a', 'b'])))
app.get('/broken-stream', (request, reply) => reply.send(Readable.from((async function* () { yield 'a'; throw new Error('broken') })())))
app.register(async (api) => {
  api.addHook('onSend', async (request, reply, payload) => { await new Promise((done) => setTimeout(done, 5)); return payload })
  api.setErrorHandler((error, request, reply) => { request.url.endsWith('empty') ? reply.code(204).send() : reply.code(200).send('handled') })
  api.get('/sent-and-returned', async (request, reply) => { const answer = { a: 1 }; reply.send(answer); return answer })
  api.get('/handled-empty', async () => ({ big: 1n }))
  api.get('/handled/not-found', (request, reply) => { reply.callNotFound() })
  api.get('/handled-throw', async () => { throw 'broken' })
  api.get('/handled-send', (request, reply) => { reply.send(new Error('broken')) })
  api.setNotFoundHandler((request, reply) => { reply.code(200).send('handled') })
  api.get('/handled-circular', async () => { const loop = {}; loop.loop = loop; return loop })
  api.get('/handled-return', async () => new Error('broken'))
}, { prefix: '/api' })
const url = await app.listen({ port: 0, host: '127.0.0.1' })
export const request = (path, init) => fetch(url + path, init)
`
    await check(
      { file: 'app.ts', source },
      { '/items/7': '{"id":"7"}', '/instance': 'hello', '/later': 'hello', '/returns-value': '{"a":1}', '/empty': '', '/lamp': '{"on":true}', '/api/sent-and-returned': '{"a":1}', '/stream': 'ab' },
      { '/throws': '500', '/sends-error': '500', '/later-error': '500', '/not-found': '404', '/unsendable': '500', '/broken-stream': 'cut off', '/prepares-cut': 'cut off', '/api/handled-throw': 'handled', '/api/handled-send': 'handled', '/api/handled-return': 'handled', '/api/handled-circular': 'handled', '/api/handled-empty': '', '/api/handled/not-found': 'handled' },
    )
  }, 30_000)

  it('hono: charges an answered call, refuses one without a valid key', async () => {
    const source = `import { Hono } from 'hono'
const app = new Hono()
app.get('/items/:id', async (c) => c.json({ id: c.req.param('id') }))
app.get('/throws', async () => { throw new Error('broken') })
app.get('/not-found', (c) => c.text('none', 404))
app.get('/nothing', async () => {})
app.get('/sets-error', async (c) => { c.res = c.text('none', 404) })
app.get('/sets-answer', async (c) => { c.res = c.text('set') })
app.use('/early/*', async (c, next) => { c.res = c.text('by middleware'); await next() })
app.get('/early/nothing', async () => {})
app.get('/early/header', async (c) => { c.header('x-seen', 'yes') })
app.get('/early/read', async (c) => { await c.res.clone().text() })
app.use('/sets-and-returns', (c, next) => next())
app.get('/sets-and-returns', async (c) => { c.res = c.text('bad', 500); return c.text('good') })
app.get('/after-next', async (c, next) => { await next(); return c.text('outer') })
app.get('/after-next', (c) => c.text('inner'))
app.get('/first/:id', async (c, next) => { c.res = c.text('first'); if (c.req.query('returned')) return next(); await next() })
app.get('/first/:id', (c) => { if (c.req.param('id') === 'fails') throw new Error('broken'); return c.text('second') })
app.get('/passed-on', (c, next) => next())
app.get('/passed-on', (c) => c.text('passed on'), (c) => c.text('unused'))
app.onError((error, c) => c.text('failed', c.req.path === '/first/fails' ? 200 : 500))
export const request = (path, init) => app.request(path, init)
`
    await check({ file: 'app.ts', source }, { '/items/7': '{"id":"7"}', '/sets-answer': 'set', '/first/7': 'first', '/first/7?returned=1': 'first', '/after-next': 'inner' }, { '/throws': '500', '/not-found': '404', '/nothing': '404', '/first/fails': 'failed', '/early/nothing': 'by middleware', '/early/header': 'by middleware', '/early/read': 'by middleware', '/sets-and-returns': '500', '/sets-error': '404', '/passed-on': 'passed on' })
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
    expect(output).toEqual(['echo', 'metered call-tool 1', 'echo hi', 'refused', 'refused', 'refused', 'true echo fail'])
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
    expect(output).toEqual(['metered call-tool 1', 'echo hi'])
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
      'metered echo 1', 'echo hi', 'refused', 'refused', 'refused',
      'metered ping 1', 'pong', 'refused', 'refused', 'refused',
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
    expect(output).toEqual(['metered echo 1', 'echo hi', 'refused', 'refused', 'refused'])
  }, 30_000)
})
