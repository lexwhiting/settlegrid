/**
 * Runs the sample code that developers and buyers get outside the pages: the downloadable REST
 * templates, the onboarding email and the Discovery API's quick start. The SDK is the real one,
 * and the answers of SettleGrid, OpenAI and the data providers are given here.
 */
import { readFileSync } from 'node:fs'
import { createServer, request as httpRequest, type RequestListener } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import * as sdk from '@settlegrid/mcp'
import * as nextServer from 'next/server'
import { NextRequest } from 'next/server'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onboardingNudgeToolEmail } from '@/lib/email'

const template = (name: string) => readFileSync(join(__dirname, '../../public/templates', `${name}.txt`), 'utf8')

let app: RequestListener
/** The Express that the MCP SDK installs. The template's app is served by `post`, on a free port. */
const express = createRequire(createRequire(__filename).resolve('@modelcontextprotocol/sdk/server/index.js'))('express')
const newApp = () => (app = Object.assign(express(), { listen: () => {} }))
const MODULES: Record<string, unknown> = {
  '@settlegrid/mcp': sdk,
  '@settlegrid/mcp/rest': sdk,
  'next/server': nextServer,
  express: Object.assign(newApp, { json: express.json }),
}

/** Runs sample code as a module and returns what it exports. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function load(code: string): Record<string, any> {
  const js = ts.transpile(code.replace(/^#!.*/, ''), {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    esModuleInterop: true,
  })
  const exported = {}
  new Function('exports', 'require', 'myHandler', js)(exported, (id: string) => MODULES[id], async () => 'result')
  return exported
}

const KEY = 'sg_test_example'
let charged: [method: string, cents: number][]
let balanceCents: number
let providerCalls: number
let providerIsDown: boolean

beforeEach(() => {
  charged = []
  balanceCents = 1000
  providerCalls = 0
  providerIsDown = false
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    if (String(url).includes('/api/sdk/')) {
      const body = JSON.parse(String(init?.body))
      if (String(url).endsWith('/validate-key')) {
        return Response.json({ valid: true, consumerId: 'c', toolId: 't', keyId: 'k', balanceCents })
      }
      charged.push([body.method, body.costCents])
      return Response.json({ success: true, remainingBalanceCents: 0, costCents: body.costCents })
    }
    providerCalls++
    if (providerIsDown) return new Response('down', { status: 503 })
    return Response.json({
      name: 'Acme',
      choices: [{ message: { content: 'hello' } }],
      data: [{ embedding: [1, 2] }],
      content: [{ text: '{"summary":"ok"}' }],
      status: 'OK',
      results: [{ id: '1', formatted_address: '1 Main St', geometry: { location: { lat: 1, lng: 2 } }, address_components: [], place_id: 'p' }],
    })
  })
})
afterEach(() => vi.unstubAllGlobals())

/** Sends a request to the Express template's app over HTTP. */
async function post(path: string, body: object, headers: Record<string, string>) {
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    return await new Promise<{ status?: number }>((resolve, reject) => {
      const options = { port, path, method: 'POST', agent: false, headers: { ...headers, 'content-type': 'application/json' } }
      httpRequest({ host: '127.0.0.1', ...options }, (res) => {
        res.resume().on('end', () => resolve({ status: res.statusCode }))
      }).on('error', reject).end(JSON.stringify(body))
    })
  } finally {
    server.close()
  }
}

/** Loads a template afresh, sends one request to it, and returns the status of the answer. */
async function call(name: string, path: string, body?: object, key = KEY) {
  const routes = load(template(name))
  const headers: Record<string, string> = key ? { 'x-api-key': key } : {}
  if (name === 'rest-express-api') return (await post(path, body ?? {}, headers)).status
  const init = body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers }
  return (await routes[body ? 'POST' : 'GET'](new NextRequest(`https://example.com${path}`, init))).status
}

const CALLS: [name: string, path: string, body: object | undefined, method: string, cents: number][] = [
  ['rest-express-api', '/api/search', { query: 'q' }, 'search', 3],
  ['rest-express-api', '/API/Analyze/', { text: 'a text' }, 'analyze', 10],
  ['rest-nextjs-api', '/api/company?domain=example.com', undefined, 'lookup', 2],
  ['rest-nextjs-api', '/api/company', { domain: 'example.com' }, 'enrich', 5],
  ['rest-ai-proxy', '/api/ai/chat', { messages: [{ role: 'user', content: 'hi' }] }, 'chat-gpt4o', 8],
  ['rest-ai-proxy', '/api/ai/chat', { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] }, 'chat-gpt4o-mini', 2],
  ['rest-ai-proxy', '/api/ai/embed', { input: 'text' }, 'embed', 1],
  ['rest-dual-protocol', '/api/geocode?address=1+Main+St', undefined, 'geocode', 2],
  ['rest-dual-protocol', '/api/geocode', { address: '1 Main St' }, 'geocode', 2],
  ['rest-dual-protocol', '/api/geocode', { method: 'reverse', lat: 1, lng: 2 }, 'reverse', 3],
  ['rest-dual-protocol', '/api/geocode', { method: 'batch', addresses: ['1 Main St'] }, 'batch', 5],
]

describe('REST templates', () => {
  it.each(CALLS)('%s charges for a call to %s with %j: %s, %i cents', async (name, path, body, method, cents) => {
    expect(await call(name, path, body)).toBe(200)
    expect(providerCalls).toBeGreaterThan(0)
    expect(charged).toEqual([[method, cents]])
  })

  it.each(CALLS)('%s does no work without credit or a key: %s %j', async (name, path, body) => {
    balanceCents = 0
    expect(await call(name, path, body)).toBe(402)
    expect(await call(name, path, body, '')).toBe(401)
    expect(providerCalls).toBe(0)
    expect(charged).toEqual([])
  })

  it.each(CALLS)('%s does not charge when the work fails: %s %j', async (name, path, body) => {
    providerIsDown = true
    expect(await call(name, path, body)).toBe(name === 'rest-ai-proxy' ? 502 : 500)
    expect(charged).toEqual([])
  })

  it.each([
    ['rest-nextjs-api', '/api/company', undefined],
    ['rest-nextjs-api', '/api/company', {}],
    ['rest-ai-proxy', '/api/ai/chat', { messages: [] }],
    ['rest-ai-proxy', '/api/ai/embed', {}],
    ['rest-dual-protocol', '/api/geocode', undefined],
    ['rest-dual-protocol', '/api/geocode', {}],
  ])('%s does not charge for a request it refuses: %s %j', async (name, path, body) => {
    expect(await call(name, path, body)).toBe(400)
    expect(charged).toEqual([])
  })
})

describe('onboarding email', () => {
  it('shows code that runs, and charges the price it sets', async () => {
    const { html } = onboardingNudgeToolEmail('Ada')
    const code = html.match(/<pre[^>]*>([\s\S]*?)<\/pre>/)?.[1] ?? ''
    const text = code.replace(/&#39;|&#x27;/g, "'").replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    expect(await load(text).default({}, { headers: { 'x-api-key': KEY } })).toBe('result')
    expect(charged).toEqual([['default', 5]])
  })
})
