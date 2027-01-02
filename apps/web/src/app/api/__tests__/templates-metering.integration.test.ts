/**
 * A call to a starter template is charged by the published SDK that its lockfile installs.
 *
 * Runs real templates from open-source-servers/, the real validate-key and meter routes, and
 * their SQL on pglite. The SDK is always the npm package, installed under a second name as a
 * test-only dependency, never packages/mcp. Redis, key hashing, fraud, rate limiting, email
 * and logging are faked.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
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
  areKeyChecksRefused: vi.fn(async () => false), areKeyChecksRefusedInRedis: vi.fn(async () => false), refuseKeyChecks: vi.fn(async () => undefined), claimDailyWarning: vi.fn(async () => false), REFUSED_SECONDS: 60,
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

const ROOT = path.resolve(process.cwd(), '../..')
const TEMPLATES = `${ROOT}/open-source-servers`
/** The SDK version the templates install, and the npm packages that the calls run on. */
const CURRENT = '0.4.0'
const PUBLISHED: Record<string, string> = { '0.1.1': 'settlegrid-mcp-0-1-1', [CURRENT]: 'settlegrid-mcp-0-4-0' }
/** Templates that need no network: the exported tool, and arguments for it. */
const SAMPLES = [
  ['settlegrid-ascii-art', 'textToArt', { text: 'HI' }],
  ['settlegrid-geohash-tools', 'encode', { lat: 48.85, lon: 2.35 }],
  ['settlegrid-roman-numerals', 'toRoman', { number: 2026 }],
] as const

const DEV = '10000000-0000-4000-8000-000000000001'
const TOOL = '20000000-0000-4000-8000-000000000001'
const BUYER = '30000000-0000-4000-8000-000000000001'
const KEY_ID = '40000000-0000-4000-8000-000000000001'
const KEY = 'sg_live_template_metering_test_key'

type Tool = (args: unknown, context: { headers: Record<string, string> }) => Promise<unknown>

const pinOf = (template: string): string =>
  JSON.parse(readFileSync(`${TEMPLATES}/${template}/package.json`, 'utf8')).dependencies['@settlegrid/mcp']
type Lock = Record<string, { version: string; integrity: string; dependencies: Record<string, string> }>
const lockOf = (dir: string): Lock => JSON.parse(readFileSync(`${dir}/package-lock.json`, 'utf8')).packages
const lockedSdk = (template: string) => lockOf(`${TEMPLATES}/${template}`)['node_modules/@settlegrid/mcp']

/** Load a template's own source with the published SDK that its lockfile installs, or another version. */
async function load(template: string, tool: string, version = lockedSdk(template).version): Promise<Tool> {
  const sdk = PUBLISHED[version]
  if (!sdk) throw new Error(`Add @settlegrid/mcp ${version} to PUBLISHED, so that this test runs it`)
  const loaded: string[] = []
  vi.resetModules()
  vi.doMock('@settlegrid/mcp', () => (loaded.push(sdk), vi.importActual(sdk)))
  const source = pathToFileURL(`${TEMPLATES}/${template}/src/server.ts`).href
  const exported = (await import(/* @vite-ignore */ source))[tool]
  expect(loaded).toEqual([sdk]) // not the workspace SDK
  return exported
}

let pg: PGlite
beforeAll(async () => {
  pg = new PGlite()
  holder.db = drizzle(pg)
  await pg.exec(`
    CREATE TABLE developers (
      id uuid PRIMARY KEY, tier text NOT NULL DEFAULT 'free', is_founding_member boolean NOT NULL DEFAULT false,
      balance_cents integer NOT NULL DEFAULT 0, under_review_cents integer NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE tools (
      id uuid PRIMARY KEY, developer_id uuid NOT NULL, slug text NOT NULL, status text NOT NULL DEFAULT 'active',
      pricing_config jsonb, total_invocations integer NOT NULL DEFAULT 0,
      total_revenue_cents integer NOT NULL DEFAULT 0, verified boolean NOT NULL DEFAULT false,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE consumers (id uuid PRIMARY KEY, global_balance_cents integer NOT NULL DEFAULT 0, academic_granted_at timestamptz);
    CREATE TABLE consumer_tool_balances (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), consumer_id uuid NOT NULL, tool_id uuid NOT NULL,
      balance_cents integer NOT NULL DEFAULT 0, spending_limit_cents integer, spending_limit_period text,
      current_period_spend_cents integer NOT NULL DEFAULT 0, period_reset_at timestamptz
    );
    CREATE TABLE processed_webhook_events (event_id text PRIMARY KEY, source text NOT NULL, event_type text NOT NULL, processed_at timestamptz NOT NULL DEFAULT now());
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
      TRUNCATE developers, tools, consumers, consumer_tool_balances, api_keys, processed_webhook_events, invocations;
      INSERT INTO developers (id) VALUES ('${DEV}');
      INSERT INTO tools (id, developer_id, slug) VALUES ('${TOOL}', '${DEV}', '${template.replace('settlegrid-', '')}');
      INSERT INTO consumers VALUES ('${BUYER}', 0);
      INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents) VALUES ('${BUYER}', '${TOOL}', 10);
      INSERT INTO api_keys (id, consumer_id, tool_id, key_hash, last_used_at) VALUES ('${KEY_ID}', '${BUYER}', '${TOOL}', '${KEY}', now());
    `)
  })

  it('the SDK under test is the npm package that the lockfile installs', () => {
    const { version, integrity } = lockedSdk(template)
    const name = PUBLISHED[version]
    const installed = `${ROOT}/node_modules/${name}`
    const repository = lockOf(ROOT)
    const zod = repository[`node_modules/${name}/node_modules/zod`] ?? repository['node_modules/zod']

    expect(repository[`node_modules/${name}`]).toMatchObject({ version, integrity })
    expect(zod.integrity).toBe(lockOf(`${TEMPLATES}/${template}`)['node_modules/zod'].integrity)
    expect(JSON.parse(readFileSync(`${installed}/package.json`, 'utf8')).version).toBe(version)
    expect(createRequire(import.meta.url).resolve(name).startsWith(`${realpathSync(installed)}/`)).toBe(true)
    expect(realpathSync(installed)).toBe(installed) // a real install, not a link to packages/mcp
  })

  it('a call takes the price from the buyer and credits the developer', async () => {
    serve()
    expect(await (await load(template, tool))(args, context)).toBeTruthy()
    await vi.waitFor(() => expect(replies).toEqual([200]))
    expect(await money()).toEqual({ buyer: 9, developer: 1, revenue: 1, calls: 1 })
  })

  it('a charge delivered twice moves money once', async () => {
    // The first charge is stored, but its reply is lost, so the SDK sends it again.
    serve(async (send, attempt) => {
      const reply = await send()
      return attempt === 1 && reply.ok ? new Response('{}', { status: 503 }) : reply
    })
    await (await load(template, tool))(args, context)
    await vi.waitFor(() => expect(replies).toEqual([503, 200]))
    expect(await money()).toEqual({ buyer: 9, developer: 1, revenue: 1, calls: 1 })
  })

  it('the developer is not credited when the buyer cannot be debited', async () => {
    // The credit is spent elsewhere after the key check, so the charge itself is refused.
    serve(async (send) => {
      await pg.exec('UPDATE consumer_tool_balances SET balance_cents = 0')
      return send()
    })
    await (await load(template, tool))(args, context)
    await vi.waitFor(() => expect(replies).toEqual([402]))
    expect(await money()).toEqual({ ...UNCHANGED, buyer: 0 })
  })

  it('a charge that fails halfway keeps nothing, and its retry charges once', async () => {
    // The first charge takes the price from the buyer, but then cannot credit the developer.
    await pg.exec('ALTER TABLE developers ADD CONSTRAINT credit_down CHECK (balance_cents = 0)')
    const repair = () => pg.exec('ALTER TABLE developers DROP CONSTRAINT IF EXISTS credit_down')
    let afterFailure: unknown
    try {
      serve(async (send, attempt) => {
        const reply = await send()
        if (attempt === 1) {
          afterFailure = await money()
          await repair()
        }
        return reply
      })
      await (await load(template, tool))(args, context)
      await vi.waitFor(() => expect(replies).toEqual([500, 200]))
    } finally {
      await repair()
    }
    expect(afterFailure).toEqual(UNCHANGED)
    expect(await money()).toEqual({ buyer: 9, developer: 1, revenue: 1, calls: 1 })
  })

  it('SDK 0.1.1 returns the result, but its charge is refused and nothing is written', async () => {
    serve()
    expect(await (await load(template, tool, '0.1.1'))(args, context)).toBeTruthy()
    await vi.waitFor(() => expect(replies).toEqual([401]))
    expect(await money()).toEqual(UNCHANGED)
  })

  it('an unknown API key does not run the tool or write anything', async () => {
    serve()
    const call = (await load(template, tool))(args, { headers: { 'x-api-key': `${KEY}_unknown` } })
    await expect(call).rejects.toThrow()
    expect([replies, await money()]).toEqual([[], UNCHANGED])
  })
})

describe('the templates', () => {
  const templates = readdirSync(TEMPLATES).filter((name) => existsSync(`${TEMPLATES}/${name}/package.json`))

  it('all install an SDK whose charges the server accepts', () => {
    expect(templates.length).toBeGreaterThan(900)
    expect(templates.filter((name) => pinOf(name) !== `^${CURRENT}`)).toEqual([])
  })

  it('have lockfiles that install the same SDK as their package.json', () => {
    const locked = templates.filter((name) => existsSync(`${TEMPLATES}/${name}/package-lock.json`))
    expect(locked.length).toBeGreaterThan(0)
    const tested = lockOf(ROOT)[`node_modules/${PUBLISHED[CURRENT]}`].integrity
    const stale = locked.filter((name) => {
      const wanted = lockOf(`${TEMPLATES}/${name}`)[''].dependencies['@settlegrid/mcp']
      return wanted !== pinOf(name) || lockedSdk(name).integrity !== tested
    })
    expect(stale).toEqual([])
  })
})
