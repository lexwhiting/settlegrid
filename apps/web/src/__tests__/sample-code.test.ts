/**
 * Runs the sample code that developers and buyers get outside the pages: the downloadable REST
 * templates and the onboarding email. The SDK is the real one, and it calls the real validate-key
 * and meter routes on a pglite database, so each case checks the balances themselves. The answers
 * of OpenAI and the data providers are given here.
 *
 * The schema is a test-only CREATE TABLE bootstrap (no drizzle-kit, no migrations).
 */
import { readFileSync } from 'node:fs'
import { createServer, request as httpRequest, type RequestListener } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import * as sdk from '@settlegrid/mcp'
import { drizzle } from 'drizzle-orm/pglite'
import * as nextServer from 'next/server'
import { NextRequest } from 'next/server'
import ts from 'typescript'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as schema from '@/lib/db/schema'

const holder = vi.hoisted(() => ({ db: null as unknown }))

vi.mock('@/lib/db', () => ({ get db() { return holder.db } }))
vi.mock('@/lib/redis', () => ({ getRedis: () => null, tryRedis: async () => null }))
vi.mock('@/lib/crypto', () => ({ apiKeyHashCandidates: (key: string) => [key] }))
vi.mock('@/lib/fraud', () => ({
  detectFraud: async () => ({ flagged: false, reasons: [], signals: [], riskScore: 0 }),
  isIpBlocked: async () => false,
  trackFailedAuth: async () => undefined,
  areKeyChecksRefused: async () => false, areKeyChecksRefusedInRedis: async () => false, refuseKeyChecks: async () => undefined, claimDailyWarning: async () => false, REFUSED_SECONDS: 60,
}))
vi.mock('@/lib/rate-limit', () => ({
  sdkLimiter: {},
  checkRateLimit: async () => ({ success: true }),
  checkTieredRateLimit: async () => ({ success: true }),
  getClientIp: () => '203.0.113.9',
}))
vi.mock('@/lib/notifications', () => ({ sendNotificationEmail: vi.fn() }))

import { POST as meter } from '@/app/api/sdk/meter/route'
import { POST as validateKey } from '@/app/api/sdk/validate-key/route'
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

const KEY = 'sg_live_sample_code_test_key'
const DEV = '10000000-0000-4000-8000-000000000001'
const TOOL = '20000000-0000-4000-8000-000000000001'
const BUYER = '30000000-0000-4000-8000-000000000001'
const KEY_ID = '40000000-0000-4000-8000-000000000001'
const UNTOUCHED = { buyer: 1000, developer: 0, revenue: 0, calls: 0 }

let pg: PGlite
/** Each charge the SDK sent, with the key that stays the same when it sends one again. */
let sent: { method: string; costCents: number; idempotencyKey: string }[]
let providerCalls: number
let providerIsDown: boolean
let creditGoesAfterCheck: boolean
let firstReplyIsLost: boolean

beforeAll(async () => {
  pg = new PGlite()
  await pg.waitReady
  await pg.exec(`
    CREATE TABLE developers (id uuid PRIMARY KEY, tier text NOT NULL DEFAULT 'free',
      is_founding_member boolean NOT NULL DEFAULT false, balance_cents integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE tools (id uuid PRIMARY KEY, developer_id uuid NOT NULL, slug text NOT NULL,
      status text NOT NULL DEFAULT 'active', pricing_config jsonb, total_invocations integer NOT NULL DEFAULT 0,
      total_revenue_cents integer NOT NULL DEFAULT 0, verified boolean NOT NULL DEFAULT false,
      updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE consumers (id uuid PRIMARY KEY, global_balance_cents integer NOT NULL DEFAULT 0);
    CREATE TABLE consumer_tool_balances (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), consumer_id uuid NOT NULL,
      tool_id uuid NOT NULL, balance_cents integer NOT NULL, spending_limit_cents integer, spending_limit_period text,
      current_period_spend_cents integer NOT NULL DEFAULT 0, period_reset_at timestamptz);
    CREATE TABLE processed_webhook_events (event_id text PRIMARY KEY, source text NOT NULL, event_type text NOT NULL, processed_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE api_keys (id uuid PRIMARY KEY, consumer_id uuid NOT NULL, tool_id uuid NOT NULL, key_hash text NOT NULL,
      status text NOT NULL DEFAULT 'active', is_test_key boolean NOT NULL DEFAULT false, ip_allowlist jsonb,
      last_used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE invocations (id uuid PRIMARY KEY, tool_id uuid NOT NULL, consumer_id uuid NOT NULL,
      api_key_id uuid NOT NULL, method text NOT NULL, cost_cents integer NOT NULL, latency_ms integer,
      status text NOT NULL, session_id text, is_test boolean NOT NULL DEFAULT false, referral_code text,
      is_flagged boolean NOT NULL DEFAULT false, metadata jsonb, created_at timestamptz NOT NULL DEFAULT now());
  `)
  holder.db = drizzle(pg, { schema })
}, 60_000)

afterAll(async () => {
  await pg?.close()
})

/** What a charge moves: the buyer's credit, the developer's balance, the tool's revenue and the stored calls. */
async function money() {
  const { rows } = await pg.query(`SELECT (SELECT balance_cents FROM consumer_tool_balances) AS buyer,
    (SELECT balance_cents FROM developers) AS developer, (SELECT total_revenue_cents FROM tools) AS revenue,
    (SELECT count(*)::int FROM invocations) AS calls`)
  return rows[0]
}
const chargedOnce = (cents: number) => ({ buyer: 1000 - cents, developer: cents, revenue: cents, calls: 1 })
const setCredit = (cents: number) => pg.query('UPDATE consumer_tool_balances SET balance_cents = $1', [cents])

beforeEach(async () => {
  sent = []
  providerCalls = 0
  providerIsDown = creditGoesAfterCheck = firstReplyIsLost = false
  await pg.exec(`
    TRUNCATE developers, tools, consumers, consumer_tool_balances, api_keys, processed_webhook_events, invocations;
    INSERT INTO developers (id) VALUES ('${DEV}');
    INSERT INTO tools (id, developer_id, slug) VALUES ('${TOOL}', '${DEV}', 'my-tool');
    INSERT INTO consumers (id) VALUES ('${BUYER}');
    INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents) VALUES ('${BUYER}', '${TOOL}', 1000);
    INSERT INTO api_keys (id, consumer_id, tool_id, key_hash, last_used_at) VALUES ('${KEY_ID}', '${BUYER}', '${TOOL}', '${KEY}', now());
  `)
  vi.stubEnv('SEARCH_ENDPOINT', 'https://search.example')
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input)
    if (url.hostname === 'settlegrid.ai') {
      const req = () => new NextRequest(url, { method: 'POST', headers: init.headers, body: String(init.body) })
      if (url.pathname === '/api/sdk/validate-key') {
        const reply = await validateKey(req())
        if (creditGoesAfterCheck) await setCredit(0)
        return reply
      }
      if (url.pathname !== '/api/sdk/meter') return Response.json({})
      sent.push(JSON.parse(String(init.body)))
      const reply = await meter(req())
      return firstReplyIsLost && sent.length === 1 ? new Response('{}', { status: 503 }) : reply
    }
    providerCalls++
    if (providerIsDown) return new Response('down', { status: 503 })
    return Response.json({
      name: 'Acme',
      choices: [{ message: { content: 'hello' } }],
      data: [{ embedding: [1, 2] }],
      content: [{ text: '{"summary":"ok"}' }],
      results: [{ id: '1', lat: 1, lng: 2 }],
    })
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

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
  const code = template(name)
  await pg.query('UPDATE tools SET slug = $1', [code.match(/(?:toolSlug: |TOOL_SLUG = )'([\w-]+)'/)?.[1]])
  const routes = load(code)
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
    expect(sent).toMatchObject([{ method, costCents: cents }])
    expect(await money()).toEqual(chargedOnce(cents))
  })

  it.each(CALLS)('%s charges once when the reply is lost and the SDK sends the charge again: %s %j', async (name, path, body, _method, cents) => {
    firstReplyIsLost = true
    expect(await call(name, path, body)).toBe(200)
    expect(sent).toHaveLength(2)
    expect(sent[0].idempotencyKey).toEqual(expect.any(String))
    expect(sent[1]).toEqual(sent[0])
    expect(await money()).toEqual(chargedOnce(cents))
  })

  it.each(CALLS)('%s pays the developer nothing when the credit is gone by the time of the charge: %s %j', async (name, path, body) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    creditGoesAfterCheck = true
    // The work is done by then, so the caller gets the answer, and the SDK tells the developer.
    expect(await call(name, path, body)).toBe(200)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('the charge was not confirmed'))
    expect(sent.length).toBeGreaterThan(0)
    expect(await money()).toEqual({ ...UNTOUCHED, buyer: 0 })
  })

  it.each(CALLS)('%s does no work without credit or a key: %s %j', async (name, path, body) => {
    expect(await call(name, path, body, '')).toBe(401)
    await setCredit(0)
    expect(await call(name, path, body)).toBe(402)
    expect(providerCalls).toBe(0)
    expect(sent).toEqual([])
    expect(await money()).toEqual({ ...UNTOUCHED, buyer: 0 })
  })

  it.each(CALLS)('%s does not charge when the work fails: %s %j', async (name, path, body) => {
    providerIsDown = true
    expect(await call(name, path, body)).toBe(name === 'rest-ai-proxy' ? 502 : 500)
    expect(sent).toEqual([])
    expect(await money()).toEqual(UNTOUCHED)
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
    expect(sent).toEqual([])
    expect(await money()).toEqual(UNTOUCHED)
  })
})

describe('onboarding email', () => {
  it('shows code that runs, and charges the price it sets', async () => {
    const { html } = onboardingNudgeToolEmail('Ada')
    const code = html.match(/<pre[^>]*>([\s\S]*?)<\/pre>/)?.[1] ?? ''
    const text = code.replace(/&#39;|&#x27;/g, "'").replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    expect(await load(text).default({}, { headers: { 'x-api-key': KEY } })).toBe('result')
    expect(sent).toMatchObject([{ method: 'default', costCents: 5 }])
    expect(await money()).toEqual(chargedOnce(5))
  })
})
