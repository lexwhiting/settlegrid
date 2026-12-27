/**
 * Runs the SDK examples that the public pages show against the real SDK, with its API calls
 * answered here, and checks the price each one charges.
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
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Features } from '@/components/marketing/features'
import { Hero } from '@/components/marketing/hero'
import { PlatformHowItWorks } from '@/components/marketing/platform/platform-how-it-works'
import { SDK_EXAMPLE } from '@/components/marketing/sdk-example'

const read = (path: string) => readFileSync(join(__dirname, '../..', path), 'utf8')
const blog = read('src/lib/blog-posts.ts')
const llmsFull = read('public/llms-full.txt')
const docs = read('src/app/docs/page.tsx')
const handbook = read('src/app/learn/handbook/page.tsx')
const protocols = read('src/app/learn/protocols/[slug]/page.tsx')

/** The first string literal after `marker` in a page's source, as the page shows it. */
function shown(source: string, marker: string, opening = 'code={`'): string {
  const start = source.indexOf(opening, source.indexOf(marker)) + opening.length - 1
  const literal = source.slice(start).match(/^(['`])(?:\\[\s\S]|(?!\1)[^\\])*\1/)
  return new Function(`return ${literal?.[0]}`)()
}
const codeIn = (answer: string) => answer.slice(answer.indexOf('import '), answer.includes('\n\nPlace this') ? answer.indexOf('\n\nPlace this') : undefined)

let charged: number[]
let balanceCents: number
let app: RequestListener
let transports: [InMemoryTransport, InMemoryTransport]

const result = async () => 'result'
/** The Express that the MCP SDK installs. The apps it makes are served by `post`, on a free port. */
const express = createRequire(createRequire(__filename).resolve('@modelcontextprotocol/sdk/server/index.js'))('express')
const newApp = () => (app = Object.assign(express(), { listen: () => {} }))
/** What the examples leave for the reader to write. */
const READERS_CODE = { myFunction: result, yourHandler: result, myHandler: result, mySearchHandler: result, myAnalyzeHandler: result, performSearch: result, processRequest: result }
const sdkModule = { ...sdk, __esModule: true }
const MODULES: Record<string, unknown> = {
  '@settlegrid/mcp': sdkModule,
  '@settlegrid/mcp/rest': sdkModule,
  express: Object.assign(newApp, { json: express.json }),
  '@modelcontextprotocol/sdk/server/index.js': mcpServer,
  '@modelcontextprotocol/sdk/types.js': mcpTypes,
  // The example talks to a client in this process, and not over stdio.
  '@modelcontextprotocol/sdk/server/stdio.js': { StdioServerTransport: function () { return transports[1] } },
}

/** Runs an example as a module and returns what it exports, and the names asked for. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function load(example: string, names = ''): Promise<Record<string, any>> {
  const code = ts.transpile(`${example}\nexport { ${names} }`, {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  })
  const exported = {}
  const AsyncFunction = (async () => {}).constructor as FunctionConstructor
  await new AsyncFunction('exports', 'require', 'app', ...Object.keys(READERS_CODE), `{${code}}`)(exported, (id: string) => MODULES[id], newApp(), ...Object.values(READERS_CODE))
  return exported
}

const headers = { 'x-api-key': 'sg_test_example' }

async function expectCharge(example: string, name: string, cents: number) {
  const tool = (await load(example, name))[name]
  expect(await tool({}, { headers })).toBe('result')
  expect(charged).toEqual([cents])
  charged = []
}

/** Sends a request to the example's Express app over HTTP, and returns the status and body of the reply. */
async function post(path: string) {
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    return await new Promise<{ status?: number; body: object }>((resolve, reject) => {
      const options = { port, path, method: 'POST', agent: false, headers: { ...headers, 'content-type': 'application/json' } }
      httpRequest({ host: '127.0.0.1', ...options }, async (res) => {
        let text = ''
        for await (const chunk of res) text += chunk
        resolve({ status: res.statusCode, body: JSON.parse(text) })
      }).on('error', reject).end(JSON.stringify({ query: 'q', data: 'd' }))
    })
  } finally {
    server.close()
  }
}

beforeEach(() => {
  charged = []
  balanceCents = 1000
  // The components are compiled to `React.createElement` here.
  vi.stubGlobal('React', React)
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

describe('SDK examples on the public pages', () => {
  it('runs the marketing example, which charges the price it sets', async () => {
    await expectCharge(SDK_EXAMPLE, 'tool', 5)
  })

  it.each([
    ['the homepage hero', Hero],
    ['the homepage steps', Features],
    ['/platform', PlatformHowItWorks],
  ])('shows that example on %s', (_name, Section) => {
    const text = renderToStaticMarkup(React.createElement(Section)).replace(/<[^>]*>/g, '').replaceAll('&#x27;', "'")
    expect(text).toContain(SDK_EXAMPLE)
  })

  it('runs the examples in the blog posts', async () => {
    const examples = [...blog.matchAll(/`(const sg = [^`]*)`\\n`(const billed = [^`]*)`/g)]
    expect(examples).toHaveLength(3)
    for (const [, init, wrap] of examples) {
      await expectCharge(`import { settlegrid } from '@settlegrid/mcp'\n${init}\n${wrap}`, 'billed', 5)
    }
  })

  it.each([
    ['billedHandler', 5],
    ['billedSearch', 5],
    ['billedAnalyze', 10],
  ])('runs the llms-full.txt reference: %s', async (billed, cents) => {
    const blocks = [...llmsFull.matchAll(/```typescript\n([\s\S]*?)```/g)].map(([, code]) => code)
    const example = [blocks.find((b) => b.includes('settlegrid.init(')), blocks.find((b) => b.includes(' = sg.wrap(myHandler)'))]
    await expectCharge(example.join('\n'), billed, cents)
  })

  it('runs the handbook example for an MCP tool, with both of its prices', async () => {
    const example = shown(handbook, 'title="server.ts — MCP Tool"')
    await expectCharge(example, 'search', 5)
    await expectCharge(`${example}\nconst deep = sg.wrap(performSearch, { method: 'deepSearch' })`, 'deep', 15)
  })

  it('runs the /docs answer on the MCP SDK, over an MCP connection', async () => {
    transports = InMemoryTransport.createLinkedPair()
    await load(codeIn(shown(docs, "a: 'Use the @modelcontextprotocol/sdk", "a: '")))
    const client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(transports[0])

    const call = { name: 'search', arguments: { query: 'cats' } }
    expect(await client.callTool({ ...call, _meta: { 'settlegrid-api-key': 'sg_test_example' } })).toEqual({
      content: [{ type: 'text', text: 'Result for: cats' }],
    })
    expect(charged).toEqual([5])

    await expect(client.callTool(call)).rejects.toThrow('No API key provided')
    expect(charged).toEqual([5])
    await client.close()
  })

  it.each([
    ['the /docs answer on Next.js', codeIn(shown(docs, "a: 'Use settlegridMiddleware() in a route.ts", "a: '")), 10],
    ['the handbook', shown(handbook, 'title="route.ts — Next.js API Route"'), 5],
    ['the REST protocol page', shown(protocols, "slug: 'rest'", 'codeExample: `'), 10],
  ])('runs the route in %s, and refuses a call without credit', async (_name, example, cents) => {
    const { POST } = await load(example)
    const request = () => new Request('https://example.com/api/tool', { method: 'POST', headers, body: '{}' })
    expect((await POST(request())).status).toBe(200)
    expect(charged).toEqual([cents])

    balanceCents = 0
    expect((await (await load(example)).POST(request())).status).toBe(402)
    expect(charged).toEqual([cents])
  })

  it.each([
    ['the /docs quick start', shown(docs, 'title="app.ts"'), { '/api/search': 5 }],
    ['the /docs answer on Express', codeIn(shown(docs, 'How do I use SettleGrid with Express.js?', "a: '")), { '/api/search': 5, '/api/analyze': 25 }],
  ])('runs the Express routes in %s, and refuses a call without credit', async (_name, example, prices) => {
    await load(example)
    for (const [path, cents] of Object.entries(prices)) {
      charged = []
      expect(await post(path)).toMatchObject({ status: 200 })
      expect(charged).toEqual([cents])
    }
    balanceCents = 0
    charged = []
    await load(example)
    expect(await post('/api/search')).toMatchObject({ status: 402, body: { code: 'INSUFFICIENT_CREDITS' } })
    expect(charged).toEqual([])
  })

  // Express matches a path in any case, and with a slash at the end.
  it.each([
    ['/api/analyze', 25],
    ['/api/ANALYZE', 25],
    ['/API/Analyze/', 25],
    ['/api/analyze?from=/api/search', 25],
    ['/api/search', 5],
    ['/api/SEARCH/', 5],
  ])('charges the price of the route that answers: %s', async (path, cents) => {
    await load(codeIn(shown(docs, 'How do I use SettleGrid with Express.js?', "a: '")))
    const { status, body } = await post(path)
    expect(status).toBe(200)
    expect(body).toMatchObject(cents === 25 ? { analysis: 'Complete', data: 'd' } : { query: 'q' })
    expect(charged).toEqual([cents])
  })

  it.each([
    ['blog-posts.ts', blog],
    ['llms-full.txt', llmsFull],
  ])('sets no price in sg.wrap(), where the SDK does not read it: %s', (_name, text) => {
    expect(text).not.toMatch(/sg\.wrap\([^()]*costCents/)
  })
})
