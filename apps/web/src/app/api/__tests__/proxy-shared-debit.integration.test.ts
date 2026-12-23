/**
 * The API-key proxy checks the buyer's balance early and takes the money later.
 * These tests spend the credit in between, with overlapping calls, and check that
 * every path credits the developer only with what the buyer paid. Real route and
 * Drizzle queries on pglite, with a test-only SQL fixture.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'

const H = vi.hoisted(() => ({ db: null as unknown, store: new Map<string, string>(), mainFails: false as boolean | 'unreachable' }))

vi.mock('@/lib/db', () => ({
  get db() {
    return H.db
  },
}))
vi.mock('@/lib/redis', () => ({
  getRedis: () => ({
    set: async (key: string, value: string, opts?: { nx?: boolean }) => {
      if (opts?.nx && H.store.has(key)) return null
      H.store.set(key, value)
      return 'OK'
    },
    get: async (key: string) => JSON.parse(H.store.get(key) ?? 'null'),
    del: async (key: string) => void H.store.delete(key),
  }),
  tryRedis: async (fn: () => Promise<unknown>) => fn().catch(() => null),
}))
vi.mock('@/lib/crypto', () => ({ apiKeyHashCandidates: (key: string) => [key] }))
vi.mock('@/lib/fraud', () => ({
  isIpBlocked: async () => false,
  trackFailedAuth: async () => {},
  detectFraud: async () => ({ flagged: false, riskScore: 0, signals: [], reasons: [] }),
}))
vi.mock('@/lib/rate-limit', () => ({
  getClientIp: () => '192.0.2.1',
  sdkLimiter: {},
  checkRateLimit: async () => ({ success: true }),
}))
vi.mock('@/lib/safe-egress', () => ({
  SsrfBlockedError: class SsrfBlockedError extends Error {},
  assertSafeUrlSync: () => {},
  safeFetch: async (url: string) => {
    await new Promise((r) => setTimeout(r, 20))
    if (H.mainFails === 'unreachable') throw new Error('unreachable')
    return H.mainFails && url.includes('main') ? new Response('down', { status: 503 }) : Response.json({ ok: true })
  },
}))

import { POST } from '@/app/api/proxy/[slug]/route'

const DEV = '10000000-0000-4000-8000-000000000001'
const TOOL = '20000000-0000-4000-8000-000000000001'
const BUYER = '30000000-0000-4000-8000-000000000001'
const KEY_ID = '40000000-0000-4000-8000-000000000001'
const BACKUP_DEV = '10000000-0000-4000-8000-000000000002'
const BACKUP_TOOL = '20000000-0000-4000-8000-000000000002'
const KEY = 'sg_live_proxy_debit_test_key'
const pg = new PGlite()

beforeAll(async () => {
  H.db = drizzle(pg)
  await pg.exec(`
    CREATE TABLE developers (
      id uuid PRIMARY KEY, slug text, balance_cents integer NOT NULL DEFAULT 0, updated_at timestamptz
    );
    CREATE TABLE tools (
      id uuid PRIMARY KEY, developer_id uuid NOT NULL, slug text NOT NULL, name text NOT NULL,
      status text NOT NULL DEFAULT 'active', category text, proxy_endpoint text, pricing_config jsonb,
      total_invocations integer NOT NULL DEFAULT 0, total_revenue_cents integer NOT NULL DEFAULT 0,
      updated_at timestamptz
    );
    CREATE TABLE consumers (id uuid PRIMARY KEY, global_balance_cents integer NOT NULL DEFAULT 0);
    CREATE TABLE consumer_tool_balances (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), consumer_id uuid NOT NULL, tool_id uuid NOT NULL,
      balance_cents integer NOT NULL DEFAULT 0, current_period_spend_cents integer NOT NULL DEFAULT 0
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

afterAll(() => pg.close())

/** A 5-cent tool, a backup in the same category, and a buyer with the given credit. */
async function setup(credit: { tool?: number; general?: number }, opts: { cache?: boolean; mainFails?: typeof H.mainFails; price?: number } = {}) {
  H.store.clear()
  H.mainFails = opts.mainFails ?? false
  // Caching is on unless a tool turns it off, so "cached" is the default configuration.
  const pricing = JSON.stringify({ defaultCostCents: opts.price ?? 5, ...(opts.cache ? {} : { cacheTtlSeconds: 0 }) })
  await pg.exec(`
    TRUNCATE developers, tools, consumers, consumer_tool_balances, api_keys, invocations;
    INSERT INTO developers (id, slug) VALUES ('${DEV}', 'dev'), ('${BACKUP_DEV}', 'backup-dev');
    INSERT INTO tools (id, developer_id, slug, name, category, proxy_endpoint, pricing_config) VALUES
      ('${TOOL}', '${DEV}', 'demo', 'Demo', 'search', 'https://main.example', '${pricing}'),
      ('${BACKUP_TOOL}', '${BACKUP_DEV}', 'backup', 'Backup', 'search', 'https://backup.example', '{}');
    INSERT INTO consumers VALUES ('${BUYER}', ${credit.general ?? 0});
    INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents)
      VALUES ('${BUYER}', '${TOOL}', ${credit.tool ?? 0});
    INSERT INTO api_keys (id, consumer_id, tool_id, key_hash) VALUES ('${KEY_ID}', '${BUYER}', '${TOOL}', '${KEY}');
  `)
}

const call = (idempotencyKey: string) =>
  POST(
    new NextRequest('https://settlegrid.ai/api/proxy/demo', {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'idempotency-key': idempotencyKey },
      body: '{"q":1}',
    }),
    { params: Promise.resolve({ slug: 'demo' }) },
  )

const overlapping = (n: number) => Promise.all(Array.from({ length: n }, (_, i) => call(`call-${i}`)))
const statuses = (replies: Response[]) => replies.map((r) => r.status).sort()
const charged = (replies: Response[]) =>
  replies.reduce((sum, r) => sum + Number(r.headers.get('X-SettleGrid-Cost-Cents') ?? 0), 0)

/** Let the un-awaited cache write finish. */
const settle = () => new Promise((r) => setTimeout(r, 50))

async function money() {
  await settle()
  const { rows } = await pg.query(`SELECT
    (SELECT balance_cents FROM consumer_tool_balances) AS tool,
    (SELECT global_balance_cents FROM consumers) AS general,
    (SELECT sum(balance_cents)::int FROM developers) AS developers,
    (SELECT sum(total_revenue_cents)::int FROM tools) AS revenue,
    (SELECT coalesce(sum(cost_cents), 0)::int FROM invocations) AS recorded`)
  return rows[0]
}

describe.each([
  ['tool credit', 'tool'],
  ['general credit', 'general'],
] as const)('overlapping proxy calls, with %s for only one of them', (_name, kind) => {
  it('main path: credits the developer once', async () => {
    await setup({ [kind]: 5 })
    expect(statuses(await overlapping(4))).toEqual([200, 200, 200, 200])
    expect(await money()).toEqual({ tool: 0, general: 0, developers: 5, revenue: 5, recorded: 5 })
  })

  it('cached path: charges one call and refuses the others', async () => {
    await setup({ [kind]: 10 }, { cache: true })
    expect((await call('fills-the-cache')).status).toBe(200)
    await settle()

    const replies = await overlapping(4)
    expect(statuses(replies)).toEqual([200, 402, 402, 402])
    const served = replies.find((r) => r.status === 200)
    expect(served?.headers.get('X-SettleGrid-Cache')).toBe('HIT')
    expect(await replies.find((r) => r.status === 402)?.json()).toMatchObject({ code: 'INSUFFICIENT_BALANCE' })
    expect(await money()).toEqual({ tool: 0, general: 0, developers: 10, revenue: 10, recorded: 10 })
  })

  it('failover path: delivers every reply, and charges and credits one', async () => {
    await setup({ [kind]: 5 }, { mainFails: true })
    const replies = await overlapping(4)

    expect(statuses(replies)).toEqual([200, 200, 200, 200])
    expect(charged(replies)).toBe(5)
    expect(await money()).toEqual({ tool: 0, general: 0, developers: 5, revenue: 5, recorded: 5 })
    const { rows } = await pg.query(`SELECT metadata->>'collectedFrom' AS source, count(*)::int AS calls
      FROM invocations WHERE (metadata->>'intendedCostCents')::int = 5 GROUP BY 1 ORDER BY 2`)
    expect(rows).toEqual([
      { source: kind === 'tool' ? 'per_tool' : 'global', calls: 1 },
      { source: 'none', calls: 3 },
    ])
    const tool = await pg.query(`SELECT total_invocations AS calls FROM tools WHERE id = '${TOOL}'`)
    expect(tool.rows).toEqual([{ calls: 4 }])
  })
})

it('a refused cached call is charged when it is repeated after a top-up, not answered as a duplicate', async () => {
  await setup({ tool: 10 }, { cache: true })
  await call('fills-the-cache')
  await settle()
  const refused = (await overlapping(2)).findIndex((r) => r.status === 402)
  await pg.exec('UPDATE consumer_tool_balances SET balance_cents = 5')

  const retry = await call(`call-${refused}`)
  expect(retry.status).toBe(200)
  expect(retry.headers.get('X-SettleGrid-Duplicate')).toBeNull()
  expect(await money()).toEqual({ tool: 0, general: 0, developers: 15, revenue: 15, recorded: 15 })
})

/** Hold every statement that matches until the returned function is called. */
function hold(statement: RegExp) {
  let release = () => {}
  const released = new Promise<void>((r) => (release = r))
  const query = pg.query.bind(pg)
  const spy = vi.spyOn(pg, 'query').mockImplementation((async (...args: Parameters<typeof query>) => {
    if (statement.test(args[0])) await released
    return query(...args)
  }) as typeof pg.query)
  return () => {
    release()
    spy.mockRestore()
  }
}

const COUNT = /^update "tools" set "total_invocations" = [^,]+, "updated_at"/
const RECORD = /^insert into "invocations"/

// Four overlapping calls. `early` is how many replies don't need the held write.
it.each([
  ['main path: the call record', {}, RECORD, 0],
  ['main path: the count of unpaid calls', {}, COUNT, 1],
  ['main path: the count of free calls', { price: 0 }, COUNT, 0],
  ['main path: the record of a failed call', { mainFails: 'unreachable' }, RECORD, 0],
  ['cached path: the call record', { cache: true }, RECORD, 3],
  ['failover path: the count of unpaid calls', { mainFails: true }, COUNT, 1],
  ['failover path: the call record', { mainFails: true }, RECORD, 0],
] as const)('%s is stored before the reply', async (_name, opts, statement, early) => {
  await setup({ tool: 'cache' in opts ? 10 : 5 }, opts)
  if ('cache' in opts) await call('fills-the-cache').then(settle)
  const release = hold(statement)
  let replies = 0
  const calls = [1, 2, 3, 4].map((i) => call(`held-${i}`).then(() => replies++))
  await new Promise((r) => setTimeout(r, 300))
  const whileHeld = replies
  release()
  await Promise.all(calls)
  expect(whileHeld).toBe(early)
})

it('a call record that cannot be stored does not cost the buyer the reply', async () => {
  await setup({ tool: 5 })
  const query = pg.query.bind(pg)
  const spy = vi.spyOn(pg, 'query').mockImplementation((async (...args: Parameters<typeof query>) => {
    if (RECORD.test(args[0])) throw new Error('database unavailable')
    return query(...args)
  }) as typeof pg.query)
  const reply = await call('unrecorded')
  spy.mockRestore()
  expect(reply.status).toBe(200)
  expect(await money()).toEqual({ tool: 0, general: 0, developers: 5, revenue: 5, recorded: 0 })
})
