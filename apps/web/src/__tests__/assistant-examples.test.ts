/**
 * Runs the integration examples in the help chat prompt and in llms-full.txt against the real
 * SDK, with its API calls answered here, and checks what each one charges.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import * as mcpServer from '@modelcontextprotocol/sdk/server/index.js'
import * as mcpTypes from '@modelcontextprotocol/sdk/types.js'
import { readFileSync } from 'node:fs'
import { createServer, request as httpRequest, type RequestListener } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import * as sdk from '@settlegrid/mcp'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const read = (path: string) => readFileSync(join(__dirname, '../..', path), 'utf8')
const llms = read('public/llms.txt')
const llmsFull = read('public/llms-full.txt')
const prompt: string = new Function(
  `return ${read('src/app/api/chat/route.ts').match(/const SYSTEM_PROMPT = (`(?:\\[\s\S]|[^\\`])*`)/)?.[1]}`,
)()

/** The first code block after `marker`. */
const example = (text: string, marker: string) =>
  text.slice(text.indexOf(marker)).match(/```(?:ts|typescript)\n([\s\S]*?)```/)?.[1] ?? ''

let charged: number[]
let balanceCents: number
let app: RequestListener

const result = async () => 'result'
/** The Express that the MCP SDK installs. The apps it makes are served by `post`, on a free port. */
const express = createRequire(createRequire(__filename).resolve('@modelcontextprotocol/sdk/server/index.js'))('express')
const newApp = () => (app = Object.assign(express(), { listen: () => {} }))
/** What the examples leave for the reader to write. */
const READERS_CODE = { originalToolHandler: result, myHandler: result, processData: result, analyze: result }
const MODULES: Record<string, unknown> = {
  '@settlegrid/mcp': sdk,
  express: Object.assign(newApp, { json: express.json }),
  '@modelcontextprotocol/sdk/server/index.js': mcpServer,
  '@modelcontextprotocol/sdk/types.js': mcpTypes,
}

/** Runs an example as a module and returns what it exports, and the names asked for. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function load(code: string, names = ''): Record<string, any> {
  const js = ts.transpile(`${code}\nexport { ${names} }`, {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  })
  // An example may declare a name, such as `app`, that others leave to the reader.
  const exported = {}
  new Function('exports', 'require', 'app', ...Object.keys(READERS_CODE), `{${js}}`)(exported, (id: string) => MODULES[id], newApp(), ...Object.values(READERS_CODE))
  return exported
}

const KEY = 'sg_test_example'
const headers = { 'x-api-key': KEY }

/** Sends a request to the example's Express app over HTTP, and returns the status and body of the reply. */
async function post(path: string) {
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    return await new Promise<{ status?: number; body: unknown }>((resolve, reject) => {
      const options = { port, path, method: 'POST', agent: false, headers: { ...headers, 'content-type': 'application/json' } }
      httpRequest({ host: '127.0.0.1', ...options }, async (res) => {
        let text = ''
        for await (const chunk of res) text += chunk
        resolve({ status: res.statusCode, body: JSON.parse(text) })
      }).on('error', reject).end('{}')
    })
  } finally {
    server.close()
  }
}

beforeEach(() => {
  charged = []
  balanceCents = 1000
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (url.endsWith('/validate-key')) {
      return Response.json({ valid: true, consumerId: 'c', toolId: 't', keyId: 'k', balanceCents })
    }
    if (url.endsWith('/sdk/meter')) charged.push(body.costCents)
    return Response.json({ success: true, remainingBalanceCents: 0, costCents: body.costCents })
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('integration examples for AI assistants', () => {
  it('runs the MCP example in the help chat, called the way it says', async () => {
    const code = example(prompt, 'MCP tool wrapping')
    const { myTool } = load(code)
    const request = { params: { arguments: {}, _meta: { 'settlegrid-api-key': KEY } } }
    const call = new Function('myTool', 'request', code.match(/\/\/ (return myTool.*)/)?.[1] ?? '')
    expect(await call(myTool, request)).toBe('result')
    expect(charged).toEqual([5])
  })

  it('runs the MCP example in llms-full.txt over an MCP connection', async () => {
    const { server } = load(example(llmsFull, '### Monetize an MCP Tool'), 'server')
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '1.0.0' })
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
    for (const name of ['search', 'deep-research']) {
      const reply = await client.callTool({ name, arguments: {}, _meta: { 'settlegrid-api-key': KEY } })
      expect(reply.content).toEqual([{ type: 'text', text: 'results...' }])
    }
    expect(charged).toEqual([5, 25])
    await client.close()
  })

  it.each([
    ['the help chat', example(prompt, 'REST middleware, in a Next.js route'), 5],
    ['llms-full.txt', example(llmsFull, '### Monetize a Next.js API Route'), 10],
  ])('runs the Next.js route in %s, and refuses a call without credit', async (_name, code, cents) => {
    const request = () => new Request('https://example.com/api/tool', { method: 'POST', headers, body: '{}' })
    expect((await load(code).POST(request())).status).toBe(200)
    balanceCents = 0
    expect((await load(code).POST(request())).status).toBe(402)
    expect(charged).toEqual([cents])
  })

  it.each([
    ['the help chat', example(prompt, 'REST middleware, in Express'), '/api/my-endpoint'],
    ['llms-full.txt', example(llmsFull, '### Monetize an Express API'), '/api/analyze'],
  ])('runs the Express route in %s, and refuses a call without credit', async (_name, code, path) => {
    load(code)
    expect(await post(path)).toEqual({ status: 200, body: 'result' })
    // Express also accepts the path in another case, and the price stays the same.
    expect(await post(path.toUpperCase())).toEqual({ status: 200, body: 'result' })
    balanceCents = 0
    load(code)
    expect(await post(path)).toMatchObject({ status: 402, body: { code: 'INSUFFICIENT_CREDITS' } })
    expect(charged).toEqual([5, 5])
  })

  it.each([
    ['the help chat', prompt],
    ['llms.txt', llms],
    ['llms-full.txt', llmsFull],
  ])('describes billing as SDK 0.4.0 does it: %s', (_name, text) => {
    expect(text).not.toMatch(/Redis (balance|DECRBY|metering)|DECRBY|fire-and-forget|metered asynchronously|asynchronously|synchronous metering|sync metering/i)
  })
})
