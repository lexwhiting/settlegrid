import { describe, expect, it, onTestFinished } from 'vitest'
import { execFile } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { RepoType } from '../detect/index.js'
import { runTransform } from './runner.js'

// Converts small projects with `runTransform`, then runs each one in its own process and calls it.
// SettleGrid's API is replaced by a stand-in inside that process, which prints the charges, and for whom if not for the key `good`.
// What a charge does to the balances is tested in apps/web (sdk-general-credit.integration.test.ts).

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const STAND_IN = `
const real = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const { hostname, pathname } = new URL(String(url))
  if (hostname === '127.0.0.1') return real(url, init)
  if (pathname.endsWith('/validate-key')) {
    const balanceCents = { good: 100, 'good-2': 100, 'no-credit': 0 }[JSON.parse(init.body).apiKey]
    return Response.json(balanceCents === undefined
      ? { valid: false }
      : { valid: true, consumerId: 'buyer-' + JSON.parse(init.body).apiKey, toolId: 't', keyId: JSON.parse(init.body).apiKey, balanceCents })
  }
  if (pathname.endsWith('/meter')) {
    const { method, costCents, consumerId, keyId } = JSON.parse(init.body)
    console.log('metered ' + method + ' ' + costCents + (consumerId === 'buyer-good' && keyId === 'good' ? '' : ' to ' + consumerId + ' ' + keyId))
    return Response.json({ success: true, invocationId: 'i', costCents, remainingBalanceCents: 1 })
  }
  return Response.json({})
}
`

type Project = { type?: RepoType; file: string; source: string; others?: Record<string, string>; isTyped?: boolean }
/** Convert `source`, run `calls` against it and return what was printed, line by line. */
async function convertAndRun(project: Project, calls: string): Promise<string[]> {
  const dir = await fsp.mkdtemp(path.join(packageDir, '.tmp-converted-')) // here, it finds the workspace's own dependencies
  onTestFinished(() => fsp.rm(dir, { recursive: true, force: true }))
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'sample', type: project.file.endsWith('.ts') ? 'module' : 'commonjs' }))
  const files = { ...project.others, [project.file]: project.source }
  for (const [name, source] of Object.entries(files)) await fsp.writeFile(path.join(dir, name), source)
  const detect = { type: project.type ?? 'rest-api', confidence: 1, language: 'ts' as const, entryPoints: [], reasons: [] }
  const { changedFiles } = await runTransform({ rootDir: dir, detect, dryRun: false })
  expect(changedFiles.map((file) => file.path).sort()).toEqual(Object.keys(files).sort())

  await fsp.writeFile(path.join(dir, 'stand-in.mjs'), STAND_IN)
  await fsp.writeFile(path.join(dir, 'calls.mts'), calls)
  const run = (args: string[]) => promisify(execFile)(process.execPath, args, { cwd: dir, timeout: 20_000 }).catch(({ message, stdout, stderr }) => ({ stdout: `${stdout}\n${message}`, stderr }))
  await fsp.writeFile(path.join(dir, 'lists.js'), project.source.includes('import express') ? LISTS : LISTS.replace('const [onlyErrors, empty, recovers]', '[exports.onlyErrors, exports.empty, exports.recovers]').replace('long.slice', 'exports.long.slice').replaceAll('export const ', 'exports.').replace('export ', ';'))
  if (project.isTyped) expect(await run([require.resolve('typescript/bin/tsc'), ...'--noEmit --strict --noImplicitAny false --allowJs --skipLibCheck --target es2018 --module nodenext'.split(' '), ...(project.file.endsWith('.cts') ? ['--verbatimModuleSyntax'] : []), project.file])).toEqual({ stdout: '', stderr: '' })
  const { stdout, stderr } = await run(['--import', 'tsx', '--import', './stand-in.mjs', 'calls.mts'])
  return [...stdout.trim().split('\n'), ...(stderr.match(/^SettleGrid: .*/gm) ?? [])]
}

/**
 * Requests every path with a good key, then `/items/7` and `alsoRefused` without one, with a wrong one
 * and with one that has no credit. `request` is a function that the converted file exports.
 */
const callAll = (paths: string[], alsoRefused: string[]) => `
import { request } from './app.js'
const call = async (path, key) => { // the app's own token must not be taken for the caller's key
  const response = await request(path, { headers: { authorization: 'Bearer app', connection: 'close', ...(key && { 'x-api-key': key }) } }).catch(() => new Response('cut off'))
  const isRefusal = [401, 402].includes(response.status)
  const { error } = isRefusal ? await response.json().catch(() => ({})) : {}
  const isForRoute = !response.headers.get('content-type')?.startsWith('application/json') || JSON.stringify([...response.headers]).includes('for-route')
  const answer = isRefusal && (!error || isForRoute) ? 'wrong refusal' : response.status
  console.log(path + ' ' + (response.ok ? await response.text().catch(() => 'cut off') : answer))
  await new Promise((done) => setTimeout(done, 50)) // time for a charge that should not be made
}
for (const path of ${JSON.stringify(paths)}) await call(path, 'good')
for (const path of ['/items/7', ...${JSON.stringify(alsoRefused)}]) for (const key of [undefined, 'wrong', 'no-credit']) await call(path, key)
process.exit()
`
const listen = (exported: string) => `const server = app.listen(0, '127.0.0.1')
${exported} async (path, init) => {
  if (!server.listening) await new Promise((done) => server.on('listening', done))
  return fetch('http://127.0.0.1:' + Object(server.address()).port + path, init)
}
`

/** Handler lists in a file of their own, so the converted file doesn't show that they are lists. */
const LISTS = `const allow = (req, res, next) => next()
export const short = [allow, (req, res) => { res.send('short') }]
export const long = [allow, [allow, (req, res) => { res.send('long') }], (error, req, res, next) => next(error), (error, req, res, next) => next(error)]
export const [onlyErrors, empty, recovers] = [long.slice(2), [], [(req, res) => { req.path === '/list-file' ? res.sendFile('/no/such/file') : res.render('none.tpl') }, (error, req, res, next) => { res.end('local') }]]
`
const EXPRESS_ROUTES = `
app.get('/short', lists.short)
app.route('/long').get(lists.long)
app.get('/free', (req, res) => { res.send('free') }, lists.onlyErrors)
app.engine('tpl', () => {}); app.get(['/list-file', '/list-view'], lists.recovers)
app.route('/open').get((req, res) => { res.send('open') }, lists.empty)
app.use('/items', (req, res, next) => {
  if (req.headers['x-api-key'] !== 'good') res.set({ 'content-encoding': 'gzip', 'transfer-encoding': 'chunked', trailer: 'for-route' })
  res.type('image/png').set(Object.fromEntries(['cache-control', 'cdn-cache-control', 'surrogate-control', 'content-disposition', 'etag', 'expires', 'last-modified'].map((name) => [name, 'for-route'])))
  next()
})
app.get('/items/:id', async (req, res) => { res.json({ id: req.params.id }) })
function named(req, res) { res.send('named') }
app.get('/named', (req, res, next) => next(), named)
app.route('/chained').get((req, res) => { res.send('chained') })
app.get('/later', (req, res) => { setTimeout(() => res.send('later'), 5) })
app.get('/then-next', (req, res, next) => { res.send('sent'); next() })
app.get('/throws', async () => { throw new Error('broken') })
app.get('/next-error', (req, res, next) => { next(new Error('broken')) })
app.get('/later-error', (req, res, next) => { setTimeout(() => next(new Error('broken')), 5) })
app.use(['/then-route', '/then-fails'], (req, res, next) => { const end = res.end; res.end = (...args) => { setTimeout(() => end.apply(res, args), 5) }; next() })
app.get('/then-route', (req, res, next) => { res.send('sent'); next('route') })
app.get('/then-fails', (req, res, next) => { res.send('sent'); next('route') }); app.use('/then-fails', (req, res) => { res.statusCode = 500 })
app.get('/then-missing', (req, res, next) => { res.send('sent'); next() })
app.use('/older', (req, res, next) => { req[Symbol.for('settlegrid.charged')] = false; next() }); app.get('/older', (req, res) => { res.send('newer') }) // as a route converted by an older version does
app.use('/then-missing', (req, res) => { res.statusCode = 404 })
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
app.get(['/writes-nothing', '/writes-part'], (req, res, next) => { res.write(req.path === '/writes-part' ? 'part, ' : ''); next() })
app.get('/writes-nothing-cut', (req, res) => { res.write(''); setTimeout(() => res.destroy(), 5) })
app.get(['/destroyed', '/disconnected'], (req, res, next) => { (req.path === '/destroyed' ? res : req.socket).destroy(); res.write('x', () => {}); next() })
app.get('/cut-off', (req, res) => { res.write('paid'); setTimeout(() => res.destroy(), 5) })
app.get(['/falls-through', '/headed', '/answered', '/flushed'], (req, res, next) => { next() })
app.get('/flushed', (req, res) => { res.end('paid') })
app.use(['/falls-through', '/later-on', '/headed', '/prepares', '/fails-to-write', '/writes-nothing', '/writes-part'], (req, res) => { res.end('fell through') })
app.use(['/then-next', '/then-route', '/answered', '/ends-again'], () => {})
app.use((error, req, res, next) => { res.headersSent ? next(error) : res.status(req.path === '/handled-file' ? 200 : 500).end('handled') })
`
const EXPRESS_CHARGED = { '/items/7': '{"id":"7"}', '/short': 'short', '/long': 'long', '/named': 'named', '/chained': 'chained', '/later': 'later', '/then-next': 'sent', '/then-route': 'sent', '/then-missing': 'sent', '/older': 'newer', '/nested': 'once', '/flushed': 'paid', '/cut-off': 'cut off' }
// A handler that fails, answers with an error or passes the request on, at once or later, is not charged
const EXPRESS_FREE = { '/then-fails': '500', '/list-file': '500', '/list-view': '500', '/free': 'free', '/open': 'open', '/throws': '500', '/next-error': '500', '/later-error': '500', '/later-on': 'fell through', '/falls-through': 'fell through', '/headed': 'fell through', '/prepares': 'fell through', '/prepares-cut': 'cut off', '/answered': 'by middleware', '/ends-again': 'by middleware', '/fails-to-write': 'fell through', '/writes-nothing': 'fell through', '/writes-part': 'part, fell through', '/writes-nothing-cut': 'cut off', '/destroyed': 'cut off', '/disconnected': 'cut off', '/not-found': '404', '/own-error': 'mine', '/handled-file': 'handled', '/no-file': '500' }

/** What `callAll` prints when only the routes in `charged` are charged. */
const printed = (charged: Record<string, string>, free: Record<string, string>) => [
  ...Object.keys(charged).map((route) => `metered get:${route.replace('7', ':id').replace(/\?.*/, '')} 1`),
  ...Object.entries({ ...charged, ...free }).map((answer) => answer.join(' ')),
  ...['/items/7 401', '/items/7 401', '/items/7 402'],
]

describe('converted REST projects', () => {
  // The reply can be sent before the charge is made, so the lines are compared in sorted order
  const check = async (project: Project, charged: Record<string, string>, free: Record<string, string>, others: { refused?: Record<string, string[]>; logged?: string[] } = {}) => {
    const { refused = {}, logged = [] } = others
    const calls = callAll(Object.keys({ ...charged, ...free }), Object.keys(refused))
    expect((await convertAndRun(project, calls)).sort()).toEqual([...printed(charged, free), ...Object.entries(refused).flatMap(([route, answers]) => answers.map((answer) => `${route} ${answer}`)), ...logged].sort())
  }

  it.each([
    ['TypeScript, ES modules', 'app.ts', "import express from 'express'\nimport * as lists from './lists.js'\n", 'export const request ='],
    ['JavaScript, CommonJS', 'app.js', "#!/usr/bin/env node\n'use strict'\nconst express = require('express')\nconst lists = require('./lists.js')\n", 'exports.request ='],
  ])('express (%s): charges an answered call, refuses one without a valid key', async (_name, file, start, exported) => {
    const source = `${start}const app = express()\n${EXPRESS_ROUTES}${listen(exported)}`
    await check({ file, source }, EXPRESS_CHARGED, EXPRESS_FREE, { refused: { '/flushed': ['cut off', 'cut off', 'cut off'], '/short': ['401', '401', '402'], '/long': ['401', '401', '402'] }, logged: ['/free', '/open', '/own-error'].map((route) => `SettleGrid: get:${route} is not billed, because it ends with an error handler or an empty list. Put billed() around the handler before it.`) })
  }, 30_000)

  it('hono: charges an answered call, refuses one without a valid key', async () => {
    const source = `import { Hono } from 'hono'
const app = new Hono()
for (const path of ['/items/*', '/early/*']) app.use(path, async (c, next) => { // like CORS middleware, sets a header first
  c.res.headers.set('x-app', 'yes')
  if (!c.req.header('x-api-key')) for (const [name, value] of [['content-length', '2'], ['content-type', 'image/png'], ['last-modified', 'for-route']]) c.header(name, value)
  await next()
  const { status, headers } = c.res
  if ([401, 402].includes(status) && (!headers.has('x-app') || headers.has('content-length'))) console.log('wrong headers')
})
app.get('/other-tool', async () => { throw new (await import('@settlegrid/mcp')).InvalidKeyError() })
app.get('/items/:id', async (c) => c.json({ id: c.req.param('id') }))
app.get('/throws', async () => { throw new Error('broken') })
app.get('/not-found', (c) => c.text('none', 404))
app.get('/nothing', async () => {})
app.get('/sets-error', async (c) => { c.res = c.text('none', 404) })
app.get('/sets-answer', async (c) => { c.res = c.text('set') })
app.use('/early/*', async (c, next) => { c.res = c.text('by middleware', 200, { 'content-length': '13' }); await next() })
app.get('/early/logs', (c) => { console.log('handler ran'); return c.text('dropped') })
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
    await check({ file: 'app.ts', source }, { '/items/7': '{"id":"7"}', '/sets-answer': 'set', '/first/7': 'first', '/first/7?returned=1': 'first', '/after-next': 'inner' }, { '/throws': '500', '/other-tool': '500', '/not-found': '404', '/nothing': '404', '/first/fails': 'failed', '/early/logs': 'by middleware', '/early/nothing': 'by middleware', '/early/header': 'by middleware', '/early/read': 'by middleware', '/sets-and-returns': '500', '/sets-error': '404', '/passed-on': 'passed on' }, {
      // Refused, although middleware already set an answer. The handler runs only for the call with a good key.
      refused: { '/early/logs': ['401', '401', '402'] },
      logged: ['handler ran'],
    })
  }, 30_000)

  it('two frameworks in one TypeScript file, which still compiles: each route gets the code for its own framework', async () => {
    const source = `import express from 'express'
import { Hono } from 'hono'
import { short } from './lists.js'
const app = express()
app.get('/short', short)
const pages = new Hono()
app.get('/items/:id', (req, res) => { res.json({ id: req.params.id }) })
pages.get('/hono', (c) => c.text('hono'))
${listen('const viaExpress =')}
export const request = (path, init) => path === '/hono' ? pages.request(path, init) : viaExpress(path, init)
`
    await check({ file: 'app.ts', source, isTyped: true }, { '/items/7': '{"id":"7"}', '/short': 'short', '/hono': 'hono' }, {})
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
  const bill = (source: string, script: string, project: Partial<Project> = {}) => convertAndRun({ type: 'mcp-server', file: 'server.ts', source, ...project }, script)
  const APP = "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'; import { z } from 'zod'\nexport const app = new McpServer({ name: 'x', version: '1.0.0' })\nexport default app\n"
  const calls = `
import { Client } from '@modelcontextprotocol/sdk/client/index.js'; import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'; import server from './server.js'
const [near, far] = InMemoryTransport.createLinkedPair()
const client = new Client({ name: 'test', version: '1.0.0' }); await Promise.all([server.connect(far), client.connect(near)])
console.log((await client.listTools()).tools.map((tool) => tool.name).join())
for (const { name } of (await client.listTools()).tools) {
  for (const key of ['good', undefined, 'wrong', 'no-credit']) {
    const _meta = key ? { 'settlegrid-api-key': key } : undefined
    const params = { _meta: { 'settlegrid-api-key': 'good-2' } } // what the caller enters for a tool is not a key
    const result = await client.callTool({ name, arguments: { text: 'hi', params }, _meta }).catch(() => ({ isError: true }))
    console.log(result.isError ? 'refused' : result.content[0].text)
  } }
process.exit()
`
  it('Server: bills tools/call and leaves tools/list free', async () => {
    const failing = "const failed = await client.callTool({ name: 'echo', arguments: { text: 'fail' }, _meta: { 'settlegrid-api-key': 'good' } })\nconsole.log(failed.isError, failed.content[0].text)\nprocess.exit()"
    expect(await bill(SERVER, calls.replace('process.exit()', failing))).toEqual(['echo', 'metered call-tool 1', 'echo hi', 'refused', 'refused', 'refused', 'true echo fail']) // an error isn't charged
  }, 30_000)
  it.each(['AbortSignal', 'Boolean'])('Server in a file with its own `%s`: bills as usual', async (own) => expect(await bill(`${SERVER}class ${own} {}\n`, calls)).toEqual(['echo', 'metered call-tool 1', 'echo hi', 'refused', 'refused', 'refused']), 30_000)
  it('Server in a .cts file with type imports: stays CommonJS', async () => {
    const source = SERVER.replace(/import (.*) from (.*)/g, 'const $1 = require($2)').replace('export default', 'module.exports =').replace('(request)', '(request: CallToolRequest)').replaceAll('arguments.', 'arguments!.')
    expect(await bill(`import type { CallToolRequest } from '@modelcontextprotocol/sdk/types.js'\n${source}`, calls.replace('./server.js', './server.cjs'), { file: 'server.cts', isTyped: true })).toEqual(['echo', 'metered call-tool 1', 'echo hi', 'refused', 'refused', 'refused'])
  }, 30_000)
  const keyOfItsOwn = "{ ...extra, _meta: { 'settlegrid-api-key': 'good-2' } }"
  it.each([
    ['the x-api-key header', () => ({ source: SERVER }), {}, ['metered call-tool 1']],
    ['the x-api-key header, in a file with its own `Boolean`', () => ({ source: `${SERVER}class Boolean {}\n` }), {}, ['metered call-tool 1']],
    ['the key in _meta, if the header has another', () => ({ source: SERVER }), { _meta: { 'settlegrid-api-key': 'good-2' } }, ['metered call-tool 1 to buyer-good-2 good-2']],
    ['the header, if the key in _meta is empty', () => ({ source: SERVER }), { _meta: { 'settlegrid-api-key': '' } }, ['metered call-tool 1']],
    ['both keys, if _meta has an empty one and the header of the second call another', () => ({ source: forward("{ ...extra, requestInfo: { headers: { 'x-api-key': ['good-2'] } } }"), others: { 'tools.ts': TOOLS } }), { _meta: { 'settlegrid-api-key': '' } }, ['metered echo 1 to buyer-good-2 good-2', 'metered call-tool 1']],
    ['the header, if the arguments of a tool have a key in them', () => ({ source: TOOLS }), { arguments: { text: 'hi', params: { _meta: { 'settlegrid-api-key': 'good-2' } } } }, ['metered echo 1']],
    ['the key of each call, if one runs another with a key of its own', () => ({ source: forward(keyOfItsOwn), others: { 'tools.ts': TOOLS } }), {}, ['metered echo 1 to buyer-good-2 good-2', 'metered call-tool 1']],
  ])('Server over HTTP: charges %s', async (_what, files, meta, charges) => {
    const output = await bill('', `
import { createServer } from 'node:http'; import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'; import server from './server.js'
const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true }); await server.connect(transport)
const http = createServer((req, res) => transport.handleRequest(req, res)).listen(0, '127.0.0.1', async () => {
  const response = await fetch('http://127.0.0.1:' + http.address().port, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer app', 'x-api-key': 'good' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' }, ...${JSON.stringify(meta)} } }),
  })
  console.log((await response.json()).result.content[0].text); process.exit()
})
`, files())
    expect(output).toEqual([...charges, 'echo hi'])
  }, 30_000)
  it('McpServer: bills registerTool() and tool() callbacks under the name of the tool', async () => {
    const source = `${APP}export const settings = { echo: app.registerTool('echo', { inputSchema: { text: z.string(), params: z.any() } }, async ({ text }) => ({ content: [{ type: 'text', text: 'echo ' + text }] })) as any }
class Tools { constructor(private server: McpServer) {} tool(name: string, handler: () => any) { this.server.tool(name, handler) } }
new Tools(app).tool('ping', async () => ({ content: [{ type: 'text', text: 'pong' }] }))`
    const direct = `for (const input of [{ text: 'a', _meta: { 'settlegrid-api-key': 'good' } }, { text: 'a', requestInfo: { headers: { 'x-api-key': 'good' } }, signal: {} }]) {
  console.log(await settings.echo.handler(input).then(() => 'ran', () => 'refused')) // without \`extra\`, the input is the last argument
}
process.exit()`
    const output = await bill(source, calls.replace('process.exit()', direct).replace("import server from", 'import server, { settings } from'))
    expect(output).toEqual(['echo,ping', ...['metered echo 1,echo hi', 'metered ping 1,pong'].flatMap((ran) => [...ran.split(','), 'refused', 'refused', 'refused']), 'refused', 'refused'])
  }, 30_000)
  it('McpServer: a tool that gets another name is billed under its first one', async () => {
    const source = `${APP}const added = app.registerTool('old', {}, async () => ({ content: [{ type: 'text', text: 'ran' }] }))\nadded.update({ name: 'new' })`
    expect(await bill(source, calls)).toEqual(['new', 'metered old 1', 'ran', 'refused', 'refused', 'refused'])
  }, 30_000)
  const TOOLS = `${APP}app.registerTool('echo', { inputSchema: { text: z.string(), params: z.any() } }, async ({ text }) => ({ content: [{ type: 'text', text: 'echo ' + text }], isError: text === 'fail' }))` // The handler for all calls is in one file, and the tool it runs in another
  const forward = (extra: string) => `import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { app } from './tools.js'; const run = (app.server as any)._requestHandlers.get('tools/call')
app.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => run(request, ${extra})); export default app
`
  const once = ['metered call-tool 1', 'echo hi', 'refused', 'refused', 'refused', 'true']
  it.each([
    ['the same call', 'extra', once],
    ['a call without the key', '{ signal: extra.signal }', once],
    ['a call with an empty key', "{ ...extra, _meta: { 'settlegrid-api-key': '', 'x-api-key': '' } }", once],
    ['a call with the same key in a list', "{ ...extra, _meta: { 'settlegrid-api-key': ['good'] } }", once],
    ['a call with a key that is an object', "{ ...extra, _meta: { 'settlegrid-api-key': {} } }", ['refused', ...once.slice(2)]],
    ['a call with a key of its own after an empty one', "{ ...extra, _meta: { 'settlegrid-api-key': '', 'x-api-key': 'good-2' } }", ['metered echo 1 to buyer-good-2 good-2', ...once]],
    ['a call with a wrong key after an empty list', "{ ...extra, _meta: { 'settlegrid-api-key': [], 'x-api-key': 'wrong' } }", ['refused', ...once.slice(2)]],
    ['a call with a key of its own after an empty list', "{ ...extra, _meta: { 'settlegrid-api-key': [], 'x-api-key': 'good-2' } }", ['metered echo 1 to buyer-good-2 good-2', ...once]],
    ['a call with a key of its own', keyOfItsOwn, ['metered echo 1 to buyer-good-2 good-2', ...once]],
    ['another HTTP request without a key', '{ requestInfo: { headers: {} } }', ['refused', ...once.slice(2)]],
  ])('bills each caller once when a handler passes %s to a tool in another file', async (_what, extra, expected) => {
    expect(await bill(forward(extra), calls.replace('process', "console.log((await client.callTool({ name: 'echo', arguments: { text: 'fail' }, _meta: { 'settlegrid-api-key': 'good' } })).isError)\nprocess"), { others: { 'tools.ts': TOOLS } })).toEqual(['echo', ...expected])
  }, 30_000)
  it('checks and bills a request by itself that starts while another one runs, also without a key', async () => {
    const output = await bill(TOOLS.replace('=> ({', '=> (await (globalThis as any).meanwhile(text), {'), calls.replace(/for \([^]*process/, `
const call = (text, key) => client.callTool({ name: 'echo', arguments: { text }, _meta: key && { 'settlegrid-api-key': key } }).then((result) => console.log(result.isError ? text + ' refused' : result.content[0].text))
const queue = [() => call('second'), () => call('third', 'good')]
globalThis.meanwhile = async (text) => { while (text === 'first' && queue.length) await queue.shift()() }
await call('first', 'good')
process`))
    expect(output).toEqual(['echo', 'second refused', 'metered echo 1', 'echo third', 'metered echo 1', 'echo first'])
  }, 30_000)
  it('checks and bills a tool by itself that a handler in another file runs after its own call is done, also with the same signal', async () => {
    const later = `{ (globalThis as any).later = [AsyncLocalStorage.snapshot(), (own: object) => run(request, own), extra]; return { content: [{ type: 'text', text: 'done' }] } })`
    const source = `import { AsyncLocalStorage } from 'node:async_hooks'\n${forward('extra').replace('run(request, extra))', later)}`
    const output = await bill(source, calls.replace(/for \([^]*process/, `
await client.callTool({ name: 'echo', arguments: { text: 'hi' }, _meta: { 'settlegrid-api-key': 'good' } })
const [asInTheCall, run, extra] = globalThis.later // the call has its answer, so its handler is done
for (const own of [extra, { signal: extra.signal }, {}]) console.log((await asInTheCall(run, own)).isError ? 'refused' : 'ran')
process`), { others: { 'tools.ts': TOOLS } })
    expect(output).toEqual(['echo', 'metered call-tool 1', 'metered echo 1', 'ran', 'refused', 'refused'])
  }, 30_000)
  it.each([
    ['in one declaration with the server, with a required configuration', `, z = require('zod').z
const server = new McpServer({ name: 'x', version: '1.0.0' }), tool = server.registerTool('echo', require('./config.cjs'), async () => ({ content: [{ type: 'text', text: 'ran' }] }))
module.exports = server`],
    ...['require(register())', "require('./config.cjs')[register()]", "require('./config.cjs').x, { y = register() } = require('./config.cjs')"].map((value) => [`while ${value} runs`, `
const loaded = ${value}
function register() {
  const app = new McpServer({ name: 'x', version: '1.0.0' }); app.registerTool('echo', {}, async () => ({ content: [{ type: 'text', text: 'ran' }] }))
  module.exports = app; return './config.cjs'
}`])])('CommonJS: bills a tool that is registered %s', async (_when, rest) => {
    const source = `const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js')${rest}\n`
    const load = "import fs from 'node:fs'\nfs.writeFileSync('config.cjs', 'module.exports = {}')\nconst { default: server } = await import('./server.cjs')"
    expect(await bill(source, calls.replace("import server from './server.js'", load), { file: 'server.cjs' })).toEqual(['echo', 'metered echo 1', 'ran', 'refused', 'refused', 'refused'])
  }, 30_000)
  it('charges for a result that the MCP SDK rejects after the handler is done', async () => expect(await bill(`${APP}app.registerTool('add', { outputSchema: { sum: z.number() } }, async () => ({ content: [], structuredContent: { sum: 'three' } } as any))`, calls)).toEqual(['add', 'metered add 1', 'refused', 'refused', 'refused', 'refused']), 30_000)
  it('registers and bills a tool under one name, which is read once, after the method and before the other arguments', async () => {
    const source = `${APP}let reads = 0
const definition = { get name() { app.tool = () => { throw new Error('replaced') }; return 'read-' + ++reads } }; let current = 'first'; const config = () => { current = 'second'; return {} }
const run = async () => ({ content: [{ type: 'text' as const, text: 'ran' }] })
app.tool(definition.name, run); app.registerTool(current, config(), run)`
    expect((await bill(source, calls)).filter((line) => line !== 'refused')).toEqual(['read-1,first', 'metered read-1 1', 'ran', 'metered first 1', 'ran'])
  }, 30_000)
})

describe('converted LangChain tools', () => {
  it.each([
    ['_call', 'StructuredTool', 'schema = z.object({ text: z.string() })'],
    ['invoke', 'Tool', ''],
  ])('%s: charges the key that configurable.settlegridKey gives, and nothing if the tool fails or the key is refused', async (method, base, schema) => {
    const output = await convertAndRun({
      type: 'langchain-tool',
      file: 'tool.ts',
      source: `import { ${base} } from '@langchain/core/tools'
import { z } from 'zod'
export class EchoTool extends ${base} {
  name = 'echo'
  description = 'd'
  ${schema}
  async ${method}(input) {
    if (input.text === 'fail') throw new Error('failed')
    return 'echo ' + input.text
  }
}
`,
    }, `
import { EchoTool } from './tool.js'
const tool = new EchoTool()
for (const key of ['good', undefined, 'wrong', 'no-credit']) {
  console.log(await tool.invoke({ text: 'hi' }, { configurable: { settlegridKey: () => key } }).catch(() => 'refused'))
}
console.log(await tool.invoke({ text: 'fail' }, { configurable: { settlegridKey: () => 'good' } }).catch((err) => err.message))
console.log(await tool.withConfig({ configurable: { settlegridKey: () => 'good-2' } }).invoke({ text: 'again' }))
`)
    expect(output).toEqual(['metered echo 1', 'echo hi', 'refused', 'refused', 'refused', 'failed', 'metered echo 1 to buyer-good-2 good-2', 'echo again'])
  }, 30_000)

  it('no callback or tracer gets the key, and a tool that runs itself again or is overridden is charged nothing', async () => {
    const output = await convertAndRun({
      type: 'langchain-tool',
      file: 'tool.ts',
      source: `import { StructuredTool } from '@langchain/core/tools'
import { z } from 'zod'
abstract class Base extends StructuredTool { description = 'd'; schema = z.object({ text: z.string() }) }
export class EchoTool extends Base { name = 'echo'; async ['_call']({ text }) { return 'echo ' + text } }
export class OuterTool extends Base { name = 'outer'; async _call(input, _run, config) { return 'outer ' + (await new EchoTool().invoke(input, config)) } }
export class AgainTool extends Base { name = 'again'; async _call({ text }, _run, config) { return text === 'hi' ? super.invoke({ text: 'twice' }, config) : text } }
export class FirstTool extends Base { name = 'first'; async _call() { return 'first' } }
export class SecondTool extends FirstTool { name = 'second'; async ['_call']() { return 'second' } }
`,
    }, `
import { RunnableLambda } from '@langchain/core/runnables'
import { BaseTracer } from '@langchain/core/tracers/base'
import { inspect } from 'node:util'
import * as tools from './tool.js'
const seen = []
class Tracer extends BaseTracer { name = 'tracer'; async persistRun(run) { seen.push(run) } }
const callbacks = [new Tracer(), { handleToolStart: (...all) => { seen.push(all) }, handleChainStart: (...all) => { seen.push(all) } }]
const config = { callbacks, configurable: { settlegridKey: () => 'good-2', thread: 'seen' } }
const input = { text: 'hi' }
console.log(await new tools.EchoTool().invoke(input, config))
console.log(await new tools.OuterTool().withConfig(config).invoke(input))
console.log(await RunnableLambda.from((given, passed) => new tools.EchoTool().invoke(given, passed)).invoke(input, config))
for (const name of ['AgainTool', 'FirstTool', 'SecondTool']) console.log(await new tools[name]().invoke(input, config))
const all = inspect(seen, { depth: 20, maxArrayLength: null }) + JSON.stringify(seen)
console.log(seen.length > 10, all.includes("thread: 'seen'"), all.includes('good-2'))
`)
    const charge = (name: string) => `metered ${name} 1 to buyer-good-2 good-2`
    expect(output).toEqual([charge('echo'), 'echo hi', charge('echo'), charge('outer'), 'outer echo hi', charge('echo'), 'echo hi', 'twice', 'first', 'second', 'true true false'])
  }, 30_000)
})
