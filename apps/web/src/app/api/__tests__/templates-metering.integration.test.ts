/**
 * A call to a starter template is charged by the SDK version that its package.json installs.
 *
 * Runs real templates from open-source-servers/, the real validate-key and meter routes, and
 * their SQL on pglite. A pin of 0.4.0 or later runs this repository's SDK; an older pin runs
 * the published 0.1.1, a test-only dependency. Redis, key hashing, fraud, rate limiting,
 * email and logging are faked.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'

const holder = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('@/lib/db', () => ({ get db() { return holder.db } }))
vi.mock('@/lib/redis', () => ({ getRedis: () => ({}), tryRedis: async () => null }))
vi.mock('@/lib/crypto', () => ({ apiKeyHashCandidates: (key: string) => [key] }))
vi.mock('@/lib/fraud', () => ({
  detectFraud: vi.fn(async () => ({ flagged: false, reasons: [], signals: [], riskScore: 0 })),
  isIpBlocked: vi.fn(async () => false),
  trackFailedAuth: vi.fn(async () => undefined),
}))
vi.mock('@/lib/rate-limit', () => ({
  sdkLimiter: {},
  checkRateLimit: vi.fn(async () => ({ success: true })),
  checkTieredRateLimit: vi.fn(async () => ({ success: true })),
  getClientIp: () => '203.0.113.9',
}))
vi.mock('@/lib/email', () => ({ suspiciousActivityEmail: vi.fn() }))
vi.mock('@/lib/notifications', () => ({ sendNotificationEmail: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { POST as validateKey } from '@/app/api/sdk/validate-key/route'
import { POST as meter } from '@/app/api/sdk/meter/route'

const TEMPLATES = path.resolve(process.cwd(), '../../open-source-servers')
/** The templates move to SDK 0.4.0 in three parts, by name. This is the last one moved so far. */
const MOVED_THROUGH = 'settlegrid-fifa'
/** One template per part that needs no network: its exported tool, and arguments for it. */
const SAMPLES = [['settlegrid-ascii-art', 'textToArt', { text: 'HI' }]] as const

const DEV = '10000000-0000-4000-8000-000000000001'
const TOOL = '20000000-0000-4000-8000-000000000001'
const BUYER = '30000000-0000-4000-8000-000000000001'
const KEY_ID = '40000000-0000-4000-8000-000000000001'
const KEY = 'sg_live_template_metering_test_key'

type Sdk = 'pinned' | '0.1.1'
type Tool = (args: unknown, context: { headers: Record<string, string> }) => Promise<unknown>

const pinOf = (template: string): string =>
  JSON.parse(readFileSync(`${TEMPLATES}/${template}/package.json`, 'utf8')).dependencies['@settlegrid/mcp']
/** The server refuses charges from versions before 0.3.0; templates use 0.4.0 or later. */
const isCurrent = (version: string) => {
  const [major, minor] = version.replace(/^[\^~]/, '').split('.').map(Number)
  return major > 0 || minor >= 4
}

/** Load a template's own source with the SDK that its pin selects, or always with 0.1.1. */
async function load(template: string, tool: string, sdk: Sdk): Promise<Tool> {
  vi.resetModules()
  if (sdk === '0.1.1' || !isCurrent(pinOf(template))) {
    vi.doMock('@settlegrid/mcp', () => vi.importActual('settlegrid-mcp-0-1-1'))
  } else {
    vi.doUnmock('@settlegrid/mcp')
  }
  const source = pathToFileURL(`${TEMPLATES}/${template}/src/server.ts`).href
  return (await import(/* @vite-ignore */ source))[tool]
}

let pg: PGlite
beforeAll(async () => {
  pg = new PGlite()
  holder.db = drizzle(pg)
  await pg.exec(`
    CREATE TABLE developers (
      id uuid PRIMARY KEY, tier text NOT NULL DEFAULT 'free', is_founding_member boolean NOT NULL DEFAULT false,
      balance_cents integer NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE tools (
      id uuid PRIMARY KEY, developer_id uuid NOT NULL, slug text NOT NULL, status text NOT NULL DEFAULT 'active',
      pricing_config jsonb, total_invocations integer NOT NULL DEFAULT 0,
      total_revenue_cents integer NOT NULL DEFAULT 0, verified boolean NOT NULL DEFAULT false,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE consumers (id uuid PRIMARY KEY, global_balance_cents integer NOT NULL DEFAULT 0);
    CREATE TABLE consumer_tool_balances (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), consumer_id uuid NOT NULL, tool_id uuid NOT NULL,
      balance_cents integer NOT NULL DEFAULT 0, spending_limit_cents integer, spending_limit_period text,
      current_period_spend_cents integer NOT NULL DEFAULT 0, period_reset_at timestamptz
    );
    CREATE TABLE api_keys (
      id uuid PRIMARY KEY, consumer_id uuid NOT NULL, tool_id uuid NOT NULL, key_hash text NOT NULL,
      status text NOT NULL DEFAULT 'active', is_test_key boolean NOT NULL DEFAULT false,
      ip_allowlist jsonb, last_used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE invocations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tool_id uuid NOT NULL, consumer_id uuid NOT NULL,
      api_key_id uuid NOT NULL, method text NOT NULL, cost_cents integer NOT NULL, latency_ms integer,
      status text NOT NULL, session_id text, is_test boolean NOT NULL DEFAULT false, referral_code text,
      is_flagged boolean NOT NULL DEFAULT false, metadata jsonb, created_at timestamptz NOT NULL DEFAULT now()
    );
  `)
}, 60_000)
afterAll(() => pg?.close())

/** What the charge moved. The buyer starts with 10 cents, and every sample costs 1 cent. */
async function money() {
  const { rows } = await pg.query(`SELECT
    (SELECT balance_cents FROM consumer_tool_balances) buyer, (SELECT balance_cents FROM developers) developer,
    (SELECT total_revenue_cents FROM tools) revenue, (SELECT count(*)::int FROM invocations) calls`)
  return rows[0]
}
const UNCHANGED = { buyer: 10, developer: 0, revenue: 0, calls: 0 }

/** Send the SDK's requests to the real routes. `onMeter` can act around a charge or replace its reply. */
let replies: number[]
function serve(onMeter: (send: () => Promise<Response>, attempt: number) => Promise<Response> = (send) => send()) {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const request = new NextRequest(url, { method: 'POST', headers: init.headers, body: init.body as string })
    if (url.endsWith('/validate-key')) return validateKey(request)
    if (!url.endsWith('/meter')) return new Response('{}')
    const attempt = replies.push(0)
    const reply = await onMeter(() => meter(request), attempt)
    replies[attempt - 1] = reply.status
    return reply
  })
}

beforeEach(() => {
  replies = []
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.doUnmock('@settlegrid/mcp')
})

describe.each(SAMPLES)('%s', (template, tool, args) => {
  const context = { headers: { 'x-api-key': KEY } }
  beforeEach(async () => {
    await pg.exec(`
      TRUNCATE developers, tools, consumers, consumer_tool_balances, api_keys, invocations;
      INSERT INTO developers (id) VALUES ('${DEV}');
      INSERT INTO tools (id, developer_id, slug) VALUES ('${TOOL}', '${DEV}', '${template.replace('settlegrid-', '')}');
      INSERT INTO consumers VALUES ('${BUYER}', 0);
      INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents) VALUES ('${BUYER}', '${TOOL}', 10);
      INSERT INTO api_keys (id, consumer_id, tool_id, key_hash) VALUES ('${KEY_ID}', '${BUYER}', '${TOOL}', '${KEY}');
    `)
  })

  it('a call takes the price from the buyer and credits the developer', async () => {
    serve()
    expect(await (await load(template, tool, 'pinned'))(args, context)).toBeTruthy()
    await vi.waitFor(() => expect(replies).toEqual([200]))
    expect(await money()).toEqual({ buyer: 9, developer: 1, revenue: 1, calls: 1 })
  })

  it('a charge delivered twice moves money once', async () => {
    // The first charge is stored, but its reply is lost, so the SDK sends it again.
    serve(async (send, attempt) => {
      const reply = await send()
      return attempt === 1 && reply.ok ? new Response('{}', { status: 503 }) : reply
    })
    await (await load(template, tool, 'pinned'))(args, context)
    await vi.waitFor(() => expect(replies).toEqual([503, 200]))
    expect(await money()).toEqual({ buyer: 9, developer: 1, revenue: 1, calls: 1 })
  })

  it('the developer is not credited when the buyer cannot be debited', async () => {
    // The credit is spent elsewhere after the key check, so the charge itself is refused.
    serve(async (send) => {
      await pg.exec('UPDATE consumer_tool_balances SET balance_cents = 0')
      return send()
    })
    await (await load(template, tool, 'pinned'))(args, context)
    await vi.waitFor(() => expect(replies).toEqual([402]))
    expect(await money()).toEqual({ ...UNCHANGED, buyer: 0 })
  })

  it('SDK 0.1.1 returns the result, but its charge is refused and nothing is written', async () => {
    serve()
    expect(await (await load(template, tool, '0.1.1'))(args, context)).toBeTruthy()
    await vi.waitFor(() => expect(replies).toEqual([401]))
    expect(await money()).toEqual(UNCHANGED)
  })

  it('an unknown API key does not run the tool or write anything', async () => {
    serve()
    const call = (await load(template, tool, 'pinned'))(args, { headers: { 'x-api-key': `${KEY}_unknown` } })
    await expect(call).rejects.toThrow()
    expect([replies, await money()]).toEqual([[], UNCHANGED])
  })
})

describe('the moved templates', () => {
  const moved = readdirSync(TEMPLATES)
    .filter((name) => existsSync(`${TEMPLATES}/${name}/package.json`) && name <= MOVED_THROUGH)
    .sort()

  it('all install an SDK whose charges the server accepts', () => {
    expect(moved.length).toBeGreaterThan(300)
    expect(moved.filter((name) => !isCurrent(pinOf(name)))).toEqual([])
  })

  it('have lockfiles that install the same SDK as their package.json', () => {
    const locked = moved.filter((name) => existsSync(`${TEMPLATES}/${name}/package-lock.json`))
    expect(locked.length).toBeGreaterThan(0)
    const stale = locked.filter((name) => {
      const { packages } = JSON.parse(readFileSync(`${TEMPLATES}/${name}/package-lock.json`, 'utf8'))
      const wanted = packages[''].dependencies['@settlegrid/mcp']
      return wanted !== pinOf(name) || !isCurrent(packages['node_modules/@settlegrid/mcp'].version)
    })
    expect(stale).toEqual([])
  })
})
