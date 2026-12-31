/**
 * Charges on the SDK path: tool credit, then general credit (credit packs, grants).
 * Runs the real validate-key and meter routes, and in the last group the real SDK
 * calling them. Redis, key hashing, fraud, rate limiting, email and logging are faked.
 *
 * pglite runs transactions one at a time. To run the overlap tests with real lock
 * contention, point SDK_CHARGE_TEST_PG_URL at any scratch PostgreSQL server: every
 * test here then runs on 12 connections, in a temporary schema that is dropped after.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type RequestListener, type Server } from 'node:http'
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { drizzle as drizzleServer } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { NextRequest } from 'next/server'

const holder = vi.hoisted(() => ({ db: null as unknown }))
const redis = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  now: 0, // seconds; only the minutes of places end
  sendsTwice: false, // the client sends a command again if the answer to it is lost
  afterCommand: undefined as undefined | ((command: string) => unknown),
}))
// The script of checked-key.ts. The stand-in below does what it does on a real Redis server, and runs no other.
const TAKE_PLACE =
  "if redis.call('sismember', KEYS[1], ARGV[1]) == 1 then return 1 end if redis.call('scard', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end redis.call('sadd', KEYS[1], ARGV[1]) if redis.call('scard', KEYS[1]) == 1 then redis.call('expire', KEYS[1], 60) end return 1"

vi.mock('@/lib/db', () => ({ get db() { return holder.db } }))
vi.mock('@/lib/redis', () => {
  const add = (key: string, by: number) => {
    const next = Number(redis.store.get(key) ?? 0) + by
    redis.store.set(key, next)
    return next
  }
  const openPlaces = (key: string) => {
    const places = redis.store.get(key) as { ids: Set<string>; ends: number } | undefined
    return places && places.ends > redis.now ? places : undefined
  }
  const client = {
    exists: async (key: string) => (redis.store.has(key) ? 1 : 0),
    get: async (key: string) => redis.store.get(key) ?? null,
    set: async (key: string, value: unknown) => {
      redis.store.set(key, value)
      await redis.afterCommand?.('set')
    },
    incrby: async (key: string, by: number) => add(key, by),
    decrby: async (key: string, by: number) => add(key, -by),
    del: async (key: string) => {
      redis.store.delete(key)
      await redis.afterCommand?.('del')
    },
    eval: async (script: string, [key]: string[], [id, limit]: [string, number]) => {
      if (script !== TAKE_PLACE) throw new Error('unknown script')
      const run = () => {
        const places = openPlaces(key) ?? { ids: new Set<string>(), ends: redis.now + 60 }
        if (!places.ids.has(id) && places.ids.size >= limit) return 0
        redis.store.set(key, places)
        places.ids.add(id)
        return 1
      }
      if (redis.sendsTwice) run()
      const result = run()
      await redis.afterCommand?.(script)
      return result
    },
    srem: async (key: string, id: string) => {
      const run = () => {
        const places = openPlaces(key)
        places?.ids.delete(id)
        if (places?.ids.size === 0) redis.store.delete(key) // Redis keeps no empty set
      }
      if (redis.sendsTwice) run()
      run()
      await redis.afterCommand?.('srem')
    },
  }
  return { getRedis: () => client, tryRedis: async (fn: () => Promise<unknown>) => fn() }
})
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
  getClientIp: (headers: Headers) => headers.get('x-real-ip') ?? '203.0.113.9',
}))
vi.mock('@/lib/email', () => ({ suspiciousActivityEmail: vi.fn() }))
vi.mock('@/lib/notifications', () => ({ sendNotificationEmail: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { settlegrid, settlegridMiddleware, BudgetExceededError, InsufficientCreditsError, RateLimitedError } from '@settlegrid/mcp'
import { POST as validateKey } from '@/app/api/sdk/validate-key/route'
import { POST as meter } from '@/app/api/sdk/meter/route'
import { POST as meterWithMetadata } from '@/app/api/sdk/meter-with-metadata/route'
import { checkBudget, deductCreditsRedis, incrementPeriodSpend, recordInvocationAsync } from '@/lib/metering'
import { publishedCallPriceCents } from '@/app/api/sdk/general-credit'
import { admitCheckedKey } from '@/app/api/sdk/checked-key'
import { detectFraud } from '@/lib/fraud'
import { checkRateLimit, checkTieredRateLimit } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'

const DEV = '10000000-0000-4000-8000-000000000001'
const TOOL = '20000000-0000-4000-8000-000000000001'
const BUYER = '30000000-0000-4000-8000-000000000001'
const OTHER_BUYER = '30000000-0000-4000-8000-000000000002'
const KEY_ID = '40000000-0000-4000-8000-000000000001'
const KEY = 'sg_live_general_credit_test_key'
const PRICE = { model: 'per-invocation', defaultCostCents: 5 }

interface TestDb {
  exec(sql: string): Promise<unknown>
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>
  close(): Promise<void>
}
let pg: TestDb

async function openDb(): Promise<TestDb> {
  const url = process.env.SDK_CHARGE_TEST_PG_URL
  if (!url) {
    const lite = new PGlite()
    holder.db = drizzle(lite)
    return lite
  }
  const schema = `sdk_charge_${Date.now()}`
  const server = postgres(url, { max: 12, onnotice: () => {}, connection: { search_path: schema } })
  await server.unsafe(`CREATE SCHEMA ${schema}`)
  holder.db = drizzleServer(server)
  return {
    exec: async (sql) => server.unsafe(sql),
    query: async <T,>(sql: string, params: unknown[] = []) => ({
      rows: [...(await server.unsafe(sql, params as never[]))] as T[],
    }),
    close: async () => {
      await server.unsafe(`DROP SCHEMA ${schema} CASCADE`)
      await server.end()
    },
  }
}

beforeAll(async () => {
  pg = await openDb()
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
    CREATE TABLE consumers (id uuid PRIMARY KEY, global_balance_cents integer NOT NULL DEFAULT 0, academic_granted_at timestamptz);
    CREATE TABLE consumer_tool_balances (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), consumer_id uuid NOT NULL, tool_id uuid NOT NULL,
      balance_cents integer NOT NULL DEFAULT 0, spending_limit_cents integer, spending_limit_period text,
      current_period_spend_cents integer NOT NULL DEFAULT 0, period_reset_at timestamptz,
      UNIQUE (consumer_id, tool_id)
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
    CREATE TABLE referrals (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), referral_code text NOT NULL, commission_pct integer NOT NULL,
      total_earned_cents integer NOT NULL DEFAULT 0, status text NOT NULL
    );
  `)
}, 60_000)

afterAll(async () => {
  await pg?.close()
})

/** Reset to one priced tool and a buyer with the given credit. `tool: null` stores no per-tool row. */
async function setup(opts: { tool?: number | null; general?: number; pricing?: unknown; limit?: number }) {
  const { tool = null, general = 0, pricing = PRICE, limit = null } = opts
  redis.store.clear()
  redis.afterCommand = undefined
  redis.sendsTwice = false
  await pg.exec('TRUNCATE developers, tools, consumers, consumer_tool_balances, api_keys, processed_webhook_events, invocations, referrals')
  await pg.exec(`
    INSERT INTO developers (id) VALUES ('${DEV}');
    INSERT INTO tools (id, developer_id, slug) VALUES ('${TOOL}', '${DEV}', 'my-tool');
    INSERT INTO consumers VALUES ('${BUYER}', ${general}), ('${OTHER_BUYER}', 700);
    INSERT INTO api_keys (id, consumer_id, tool_id, key_hash, last_used_at) VALUES ('${KEY_ID}', '${BUYER}', '${TOOL}', '${KEY}', now());
    INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents, spending_limit_cents)
      SELECT '${BUYER}', '${TOOL}', ${tool}, ${limit} WHERE ${tool !== null};
    INSERT INTO referrals (referral_code, commission_pct, status) VALUES ('REF1', 20, 'active'), ('OLD', 20, 'revoked');
  `)
  if (pricing) await pg.query('UPDATE tools SET pricing_config = $1', [JSON.stringify(pricing)])
}

/** Every amount a charge can move. */
async function money() {
  const one = async (sql: string) => (await pg.query<{ v: number | null }>(sql)).rows[0]?.v ?? null
  return {
    tool: await one('SELECT balance_cents v FROM consumer_tool_balances'),
    general: await one(`SELECT global_balance_cents v FROM consumers WHERE id = '${BUYER}'`),
    developer: await one('SELECT balance_cents v FROM developers'),
    revenue: await one('SELECT total_revenue_cents v FROM tools'),
    calls: await one('SELECT count(*)::int v FROM invocations'),
  }
}

const commissions = async () =>
  (await pg.query('SELECT total_earned_cents v FROM referrals ORDER BY referral_code DESC')).rows.map((r) => r.v)

const request = (path: string, body: unknown) =>
  new NextRequest(`https://settlegrid.ai${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': KEY },
    body: JSON.stringify(body),
  })

const charge = (costCents: number, extra: Record<string, unknown> = {}, route = meter) =>
  route(
    request('/api/sdk/meter', {
      ...{ toolSlug: 'my-tool', consumerId: BUYER, toolId: TOOL, keyId: KEY_ID, method: 'search', costCents },
      ...extra,
    }),
  )

beforeEach(() => setup({}))

describe('POST /api/sdk/validate-key balance', () => {
  it.each([
    ['general credit only, up to the published price', { general: 1000 }, 5],
    ['general credit below the published price', { general: 3 }, 3],
    ['tool credit above the published price', { tool: 400, general: 1000 }, 400],
    ['neither is enough alone: the larger, never the sum', { tool: 3, general: 4 }, 4],
    ['no credit', {}, 0],
    ['general credit, but the tool has no published price', { general: 1000, pricing: null }, 0],
  ])('%s', async (_name, credit, expected) => {
    await setup(credit)
    const res = await validateKey(request('/api/sdk/validate-key', { apiKey: KEY, toolSlug: 'my-tool' }))
    expect(await res.json()).toMatchObject({ valid: true, isTestKey: false, balanceCents: expected })
  })
})

describe('POST /api/sdk/meter with general credit', () => {
  it('charges general credit when the buyer holds none for the tool', async () => {
    await setup({ general: 100 })
    const res = await charge(5)

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ success: true, costCents: 5, remainingBalanceCents: 95 })
    expect(await money()).toEqual({ tool: null, general: 95, developer: 5, revenue: 5, calls: 1 })
    const { rows } = await pg.query('SELECT cost_cents, status, metadata FROM invocations')
    expect(rows).toEqual([{ cost_cents: 5, status: 'success', metadata: { collectedFrom: 'global', settlegrid: { id: expect.any(String) } } }])
    const other = await pg.query(`SELECT global_balance_cents v FROM consumers WHERE id = '${OTHER_BUYER}'`)
    expect(other.rows).toEqual([{ v: 700 }])
  })

  it('uses credit held for the tool first, free of the published-price cap', async () => {
    await setup({ tool: 303, general: 100 })
    expect((await charge(300)).status).toBe(200)
    expect(await money()).toEqual({ tool: 3, general: 100, developer: 300, revenue: 300, calls: 1 })

    // 3 cents are left for the tool, so the next call moves on to general credit whole.
    expect((await charge(5)).status).toBe(200)
    expect(await money()).toEqual({ tool: 3, general: 95, developer: 305, revenue: 305, calls: 2 })
  })

  it.each([
    ['above the published price', { general: 1000 }, 6],
    ['when the tool has no published price', { general: 1000, pricing: null }, 1],
    ['above both balances, even if their sum covers it', { tool: 3, general: 4 }, 5],
  ])('refuses a cost %s and moves nothing', async (_name, credit, cost) => {
    await setup(credit)
    const before = await money()
    const res = await charge(cost)

    expect(res.status).toBe(402)
    expect(await res.json()).toMatchObject({ code: 'INSUFFICIENT_CREDITS' })
    expect(await money()).toEqual(before)
  })

  it.each([
    ['general credit', { general: 100 }],
    ['tool credit', { tool: 100 }],
  ])('a failure at the last write keeps nothing (%s), and a retry charges once', async (_name, credit) => {
    await setup(credit)
    const before = await money()
    const send = () => charge(5, { idempotencyKey: 'call-0001', referralCode: 'REF1' })
    await pg.exec('ALTER TABLE referrals ADD CONSTRAINT referrals_down CHECK (total_earned_cents = 0) NOT VALID')
    try {
      expect((await send()).status).toBe(500)
    } finally {
      await pg.exec('ALTER TABLE referrals DROP CONSTRAINT referrals_down')
    }
    expect([await money(), await commissions()]).toEqual([before, [0, 0]])

    expect((await send()).status).toBe(200)
    expect(await money()).toMatchObject({ developer: 5, revenue: 5, calls: 1 })
    expect(await commissions()).toEqual([1, 0])
  })
})

describe('POST /api/sdk/meter and the other charge paths share the stored values', () => {
  it('counts the credit and the period spend that the proxy has stored', async () => {
    await setup({ tool: 100, limit: 40 })
    expect((await charge(10)).status).toBe(200)
    const proxyCharge = `UPDATE consumer_tool_balances
      SET balance_cents = balance_cents - 25, current_period_spend_cents = current_period_spend_cents + 25`
    await pg.exec(proxyCharge)
    expect(await (await charge(10)).json()).toMatchObject({ code: 'BUDGET_EXCEEDED' })

    await pg.exec(`${proxyCharge}, spending_limit_cents = NULL`)
    await pg.exec(proxyCharge) // 15 cents are left
    expect((await charge(10)).status).toBe(200)
    expect(await (await charge(10)).json()).toMatchObject({ code: 'INSUFFICIENT_CREDITS' })
    expect(await money()).toMatchObject({ tool: 5, developer: 20, calls: 2 })
  })

  it('never takes more than the credit when /meter-with-metadata calls overlap', async () => {
    await setup({ tool: 12 })
    const calls = [meter, meterWithMetadata, meter, meterWithMetadata].map((route) => charge(5, {}, route))
    expect((await Promise.all(calls)).map((r) => r.status).sort()).toEqual([200, 200, 402, 402])
    expect(await money()).toMatchObject({ tool: 2, developer: 10, revenue: 10, calls: 2 })
  })

  it('works beside a charge that the earlier version accepted from its saved balance', async () => {
    await setup({ tool: 20, limit: 20 })
    await checkBudget(BUYER, TOOL, 5)
    expect(await deductCreditsRedis(BUYER, TOOL, 5)).toBe(15)
    expect((await charge(10)).status).toBe(200) // before the earlier version stores its 5 cents
    const call = { toolId: TOOL, consumerId: BUYER, keyId: KEY_ID, developerId: DEV, method: 'search', latencyMs: 1 }
    recordInvocationAsync({ ...call, costCents: 5 })
    incrementPeriodSpend(BUYER, TOOL, 5)
    await vi.waitFor(async () => expect(await money()).toMatchObject({ tool: 5, developer: 15, revenue: 15, calls: 2 }))

    // Its saved copies were cleared, so it too now sees both charges.
    expect(await deductCreditsRedis(BUYER, TOOL, 6)).toBeNull()
    expect(await checkBudget(BUYER, TOOL, 6)).toMatchObject({ allowed: false, currentSpendCents: 15 })
  })

  it('leaves the saved-balance helpers without a caller', () => {
    const helper = /\b(deductCreditsRedis|recordInvocationAsync|incrementPeriodSpend|checkBudget|hydrateBalance)\b/
    const files = (readdirSync('src', { recursive: true }) as string[]).filter((f) => /^(?!.*__tests__).*\.tsx?$/.test(f))
    expect(files.filter((f) => helper.test(readFileSync(`src/${f}`, 'utf8')))).toEqual(['lib/metering.ts'])
  })

  it.each([
    ['general credit', { general: 12 }, { tool: null, general: 2 }],
    ['tool credit', { tool: 12 }, { tool: 2, general: 0 }],
  ])('never takes more than the balance when calls overlap (%s)', async (_name, credit, left) => {
    await setup(credit)
    const statuses = (await Promise.all([1, 2, 3, 4].map(() => charge(5)))).map((r) => r.status)

    expect(statuses.sort()).toEqual([200, 200, 402, 402])
    expect(await money()).toEqual({ ...left, developer: 10, revenue: 10, calls: 2 })
  })
})

describe('POST /api/sdk/meter spending limit', () => {
  it.each([
    ['general credit', { tool: 0, general: 1000 }],
    ['tool credit', { tool: 1000 }],
  ])('overlapping calls cannot pass it together (%s)', async (_name, credit) => {
    await setup({ ...credit, limit: 5 })
    const replies = await Promise.all([1, 2, 3].map(() => charge(5)))

    expect(replies.map((r) => r.status).sort()).toEqual([200, 402, 402])
    const refused = replies.find((r) => r.status === 402)
    expect(await refused?.json()).toMatchObject({ code: 'BUDGET_EXCEEDED' })
    expect(await money()).toMatchObject({ developer: 5, revenue: 5, calls: 1 })
  })

  it.each([
    ['daily', 1],
    ['weekly', 7],
    ['monthly', 30],
  ])('starts a new %s period once, then applies again', async (period, days) => {
    await setup({ tool: 100, limit: 5 })
    await pg.query(
      `UPDATE consumer_tool_balances SET current_period_spend_cents = 5, spending_limit_period = $1,
       period_reset_at = now() - interval '1 hour'`,
      [period],
    )
    expect((await charge(5)).status).toBe(200)
    expect((await charge(5)).status).toBe(402)
    const { rows } = await pg.query(
      `SELECT current_period_spend_cents spent, round(extract(epoch FROM period_reset_at - now()) / 86400)::int days
       FROM consumer_tool_balances`,
    )
    expect(rows).toEqual([{ spent: 5, days }])
  })
})

/** The largest PostgreSQL integer. */
const MAX_CENTS = 2_147_483_647

/** The buyer's limit for the tool. `endsInHours` is when the period ends, if it has one. */
interface Limit { limit?: number; spent: number; period?: string; endsInHours?: number }
const setLimit = ({ limit, spent, period, endsInHours }: Limit) =>
  pg.query(
    `UPDATE consumer_tool_balances SET spending_limit_cents = $1, current_period_spend_cents = $2,
     spending_limit_period = $3, period_reset_at = now() + $4::float * interval '1 hour'`,
    [limit ?? null, spent, period ?? null, endsInHours ?? null],
  )
const period = async () =>
  (await pg.query(`SELECT current_period_spend_cents spent, round(extract(epoch FROM period_reset_at - now()) / 3600)::int hours
    FROM consumer_tool_balances`)).rows[0]

describe('POST /api/sdk/validate-key with a spending limit', () => {
  it.each<[string, { tool: number; general?: number }, Limit, number]>([
    ['what the limit leaves, when that is less than the credit', { tool: 100 }, { limit: 50, spent: 47 }, 3],
    ['the credit, when that is less than the limit leaves', { tool: 2 }, { limit: 50, spent: 47 }, 2],
    ['the same with general credit', { tool: 0, general: 100 }, { limit: 50, spent: 47 }, 3],
    ['nothing at the limit', { tool: 100, general: 100 }, { limit: 50, spent: 50, period: 'daily', endsInHours: 5 }, 0],
    ['nothing, never less, when the limit was lowered below what is spent', { tool: 100 }, { limit: 50, spent: 80 }, 0],
    ['the whole limit once the period has ended', { tool: 100 }, { limit: 50, spent: 50, period: 'daily', endsInHours: -1 }, 50],
    ['the credit without a limit', { tool: 100 }, { spent: 900 }, 100],
  ])('reports %s', async (_name, credit, limit, expected) => {
    await setup(credit)
    await setLimit(limit)
    const res = await validateKey(request('/api/sdk/validate-key', { apiKey: KEY, toolSlug: 'my-tool' }))
    expect(await res.json()).toMatchObject({ valid: true, balanceCents: expected })
  })
})

describe('POST /api/sdk/meter-with-metadata spending limit', () => {
  it('two routes, one limit: overlapping calls cannot pass it together', async () => {
    await setup({ tool: 1000, limit: 10 })
    const calls = [meterWithMetadata, meter, meterWithMetadata, meterWithMetadata].map((route) => charge(5, {}, route))
    expect((await Promise.all(calls)).map((r) => r.status).sort()).toEqual([200, 200, 402, 402])
    expect(await money()).toEqual({ tool: 990, general: 0, developer: 10, revenue: 10, calls: 2 })
    expect(await period()).toMatchObject({ spent: 10 })
  })

  it.each([
    ['the call record', 'invocations', 'cost_cents = 0'],
    ["the tool's totals", 'tools', 'total_revenue_cents = 0'],
    ["the developer's credit", 'developers', 'balance_cents = 0'],
  ])('keeps nothing when %s cannot be stored, and a retry charges once', async (_name, table, onlyIf) => {
    await setup({ tool: 100, limit: 50 })
    const before = await money()
    await pg.exec(`ALTER TABLE ${table} ADD CONSTRAINT write_down CHECK (${onlyIf}) NOT VALID`)
    try {
      expect((await charge(5, {}, meterWithMetadata)).status).toBe(500)
    } finally {
      await pg.exec(`ALTER TABLE ${table} DROP CONSTRAINT write_down`)
    }
    expect([await money(), await period()]).toEqual([before, { spent: 0, hours: null }])

    const retry = await charge(5, { metadata: { model: 'm' } }, meterWithMetadata)
    expect(retry.status).toBe(200)
    expect([await money(), await period()]).toEqual([
      { tool: 95, general: 0, developer: 5, revenue: 5, calls: 1 },
      { spent: 5, hours: null },
    ])
    const { rows } = await pg.query('SELECT id, cost_cents, status, metadata FROM invocations')
    expect(rows).toEqual([{ id: (await retry.json()).invocationId, cost_cents: 5, status: 'success', metadata: { model: 'm', settlegrid: { id: expect.any(String) } } }])
  })

  it.each<[string, number, Limit]>([
    ['no limit', 100, { spent: 7 }],
    ['no limit, period ended', 100, { spent: 7, endsInHours: -1 }],
    ['no limit, and the largest total', 100, { spent: MAX_CENTS - 1 }],
    ['under the limit', 100, { limit: 100, spent: 20, period: 'daily', endsInHours: 5 }],
    ['reaches the limit', 100, { limit: 100, spent: 95 }],
    ['over the limit', 100, { limit: 100, spent: 96, period: 'weekly', endsInHours: 5 }],
    ['over the largest limit', 100, { limit: MAX_CENTS, spent: MAX_CENTS - 1 }],
    ['over the limit and out of credit', 0, { limit: 100, spent: 96 }],
    ['out of credit, under the limit', 4, { limit: 100, spent: 20 }],
    ['a daily period has ended', 100, { limit: 100, spent: 100, period: 'daily', endsInHours: -1 }],
    ['a weekly period has ended', 100, { limit: 100, spent: 100, period: 'weekly', endsInHours: -1 }],
    ['a monthly period has ended', 100, { limit: 100, spent: 100, period: 'monthly', endsInHours: -1 }],
  ])('charges as /sdk/meter does: %s', async (_name, tool, limit) => {
    const outcome = async (route: typeof meter) => {
      await setup({ tool })
      await setLimit(limit)
      const res = await charge(5, {}, route)
      const { code, remainingBalanceCents } = await res.json()
      return { status: res.status, code, remainingBalanceCents, money: await money(), period: await period() }
    }
    const result = await outcome(meterWithMetadata)
    expect(result.status).toBeLessThan(500)
    expect(result).toEqual(await outcome(meter))
  })
})

describe('POST /api/sdk/meter with an idempotency key', () => {
  const KEYED = { idempotencyKey: 'call-0001' }

  it.each([
    ['general credit', { general: 100 }],
    ['tool credit', { tool: 100 }],
  ])('charges competing and later repeats once, with the first reply (%s)', async (_name, credit) => {
    await setup(credit)
    const send = () => charge(5, { ...KEYED, referralCode: 'REF1' })
    const replies = await Promise.all([1, 2, 3, 4].map(send)) // none has been stored yet
    expect((await charge(5, { idempotencyKey: 'call-0002', referralCode: 'OLD' })).status).toBe(200)
    replies.push(await send()) // after another charge has changed the balance

    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200, 200])
    const bodies = await Promise.all(replies.map((r) => r.json()))
    expect(bodies[0]).toMatchObject({ remainingBalanceCents: 95, costCents: 5 })
    for (const body of bodies) expect(body).toEqual(bodies[0])
    expect(await money()).toMatchObject({ developer: 10, revenue: 10, calls: 2 })
    expect(await commissions()).toEqual([1, 0])
  })

  it('refuses a key reused for another call', async () => {
    await setup({ tool: 100 })
    expect((await charge(5, KEYED)).status).toBe(200)
    const reused = await charge(6, KEYED)
    expect(reused.status).toBe(409)
    expect(await reused.json()).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' })
    expect(await money()).toMatchObject({ tool: 95, developer: 5, calls: 1 })
  })

  it('keeps the key free after a refusal, and answers a repeat with no credit or limit left', async () => {
    await setup({ tool: 0, limit: 5 })
    expect((await charge(5, KEYED)).status).toBe(402)
    await pg.exec('UPDATE consumer_tool_balances SET balance_cents = 5')
    for (let i = 0; i < 2; i++) expect((await charge(5, KEYED)).status).toBe(200)
    expect(await money()).toMatchObject({ tool: 0, developer: 5, calls: 1 })
  })
})

describe('publishedCallPriceCents', () => {
  it.each([
    [{ model: 'per-invocation', defaultCostCents: 1, methods: { a: { costCents: 9 }, b: { costCents: 2 } } }, 9],
    [{ model: 'outcome', outcomeConfig: { successCostCents: 30 } }, 30],
    [{ model: 'per-invocation', defaultCostCents: 5, outcomeConfig: { successCostCents: 30 } }, 5],
    [{ defaultCostCents: '900' }, 0],
  ])('%j is %i', (pricing, expected) => {
    expect(publishedCallPriceCents(pricing)).toBe(expected)
  })
})

describe('the SDK, for a buyer with only general credit', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('runs the tool, and charges once when the first reply is lost and it retries', async () => {
    await setup({ general: 100 })
    let charges = 0
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const req = new NextRequest(url, { method: 'POST', headers: init.headers, body: init.body as string })
      if (url.endsWith('/validate-key')) return validateKey(req)
      const reply = await meter(req)
      return url.endsWith('/meter') && ++charges === 1 ? new Response('{}', { status: 503 }) : reply
    })
    const sg = settlegrid.init({ toolSlug: 'my-tool', debug: true, pricing: { defaultCostCents: 5 } })

    expect(await sg.wrap(async () => 'result')({}, { headers: { 'x-api-key': KEY } })).toBe('result')
    expect(charges).toBe(2)
    expect(await money()).toEqual({ tool: null, general: 95, developer: 5, revenue: 5, calls: 1 })
  })

  const pricing = { defaultCostCents: 5 }
  it.each([
    ['sg.wrap()', () => settlegrid.init({ toolSlug: 'my-tool', pricing }).wrap(async () => 'result')({}, { headers: { 'x-api-key': KEY } })],
    [
      'settlegridMiddleware()',
      () =>
        settlegridMiddleware({ toolSlug: 'my-tool', pricing })(
          new Request('https://tool.example/search', { headers: { 'x-api-key': KEY } }),
          () => new Response('result'),
        ).then((r) => r.text()),
    ],
  ])('%s: the charge is stored, once, by the time the call returns', async (_name, run) => {
    await setup({ general: 100 })
    const sent: RequestInit[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const req = new NextRequest(url, { method: 'POST', headers: init.headers, body: init.body as string })
      if (url.endsWith('/validate-key')) return validateKey(req)
      if (!url.endsWith('/meter')) return new Response('{}')
      const reply = await meter(req)
      // The charge is stored, but its first reply is lost, so the SDK sends it again.
      return sent.push(init) === 1 ? new Response('{}', { status: 503 }) : reply
    })

    expect(await run()).toBe('result')
    const once = { tool: null, general: 95, developer: 5, revenue: 5, calls: 1 }
    expect(await money()).toEqual(once)

    const bodies = sent.map((init) => JSON.parse(String(init.body)))
    expect(bodies).toHaveLength(2)
    expect(bodies[0].idempotencyKey).toEqual(expect.any(String))
    expect(bodies[1].idempotencyKey).toBe(bodies[0].idempotencyKey)
    const reused = await meter(request('/api/sdk/meter', { ...bodies[0], costCents: 6 }))
    expect(reused.status).toBe(409)
    expect(await money()).toEqual(once)
  })
})

describe('the SDK, when the answer to a charge does not arrive', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const credits = [
    ['tool credit', { tool: 100, general: 40 }, { tool: 95, general: 40 }],
    ['general credit', { general: 100 }, { tool: null, general: 95 }],
  ] as const
  // What becomes of the first request: `end` runs in its transaction after everything is written, and `lose` once it has replied.
  const secondArrives = { now: () => {}, wait: Promise.resolve() }
  const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
  const overlap = () => Promise.race([secondArrives.wait.then(() => pause(100)), pause(4000)]) // 4 s: none arrived
  const noAnswer = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  const failures = [
    ['the connection drops after the charge is stored', async () => {}, async () => { throw new TypeError('fetch failed') }],
    ['the reply takes longer than the timeout', async () => {}, noAnswer],
    ['the first request is still charging when the second arrives', overlap, noAnswer],
    ['the first request is undone while the second waits', () => overlap().then(() => { throw new Error('connection lost') }), noAnswer],
  ] as const

  it.each(failures.flatMap((failure) => credits.map((credit) => [...failure, ...credit] as const)))(
    '%s: one debit and one credit (%#)',
    async (_name, end, lose, _credit, before, after) => {
      await setup(before)
      secondArrives.wait = new Promise((done) => (secondArrives.now = done))
      const db = holder.db as { transaction: (run: (tx: unknown) => Promise<unknown>) => Promise<unknown> }
      const transaction = db.transaction.bind(db)
      const bodies: string[] = []
      const replies: Promise<Response>[] = []
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const req = new NextRequest(url, { method: 'POST', headers: init.headers, body: init.body as string })
        if (url.endsWith('/validate-key')) return validateKey(req)
        if (!url.endsWith('/meter')) return new Response('{}')
        bodies.push(String(init.body))
        if (bodies.length > 1) {
          secondArrives.now()
          replies.push(meter(req))
          return (await replies[1]).clone()
        }
        const spy = vi.spyOn(db, 'transaction').mockImplementationOnce((run) =>
          transaction(async (tx) => {
            const result = await run(tx)
            await end()
            return result
          }),
        )
        replies.push(meter(req).finally(() => spy.mockRestore()))
        if (lose !== noAnswer) await replies[0]
        return lose(init.signal as AbortSignal)
      })
      const tool = vi.fn(async () => 'result')
      const sg = settlegrid.init({ toolSlug: 'my-tool', timeoutMs: 1000, pricing: { defaultCostCents: 5 } })

      expect(await sg.wrap(tool)({}, { headers: { 'x-api-key': KEY } })).toBe('result')
      const [first, second] = await Promise.all(replies)
      expect(tool).toHaveBeenCalledTimes(1)
      expect([bodies.length, bodies[1]]).toEqual([2, bodies[0]])
      const once = { ...after, developer: 5, revenue: 5, calls: 1 }
      expect(await money()).toEqual(once)
      if (first.ok) expect(await second.json()).toEqual(await first.json())

      const replay = await meter(request('/api/sdk/meter', JSON.parse(bodies[0])))
      expect(replay.status).toBe(200)
      expect(await money()).toEqual(once)
    },
  )
})

describe('SDK charges above a rate limit', () => {
  const REFUSED = { success: false, limit: 2, remaining: 0, reset: 0 }
  const ALLOWED = { ...REFUSED, success: true }
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.mocked(checkRateLimit).mockResolvedValue(ALLOWED)
    vi.mocked(checkTieredRateLimit).mockReset().mockResolvedValue(ALLOWED)
  })
  const call = { toolSlug: 'my-tool', consumerId: BUYER, toolId: TOOL, keyId: KEY_ID, method: 'search', costCents: 5 }
  const checkKey = () => validateKey(request('/api/sdk/validate-key', { apiKey: KEY, toolSlug: 'my-tool' }))
  /** A plan limit of two calls. Like the real one, a refused request isn't counted. */
  const limitToTwoCalls = () => {
    const counts = new Map<string, number>()
    vi.mocked(checkTieredRateLimit).mockImplementation(async (id, _tier, _type, _founding, options) => {
      const used = counts.get(id) ?? 0
      if (used >= 2) return REFUSED
      if (options?.count !== false) counts.set(id, used + 1)
      return ALLOWED
    })
  }

  it('charges an answered call above the plan limit, once, and says that the limit is reached', async () => {
    await setup({ tool: 100 })
    limitToTwoCalls()
    const replies = []
    for (const call of [1, 2, 3, 3]) replies.push(await charge(5, { idempotencyKey: `call-000${call}` }))
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200])
    expect(await Promise.all(replies.map(async (r) => (await r.json()).rateLimited))).toEqual([undefined, undefined, true, true])
    expect(await money()).toEqual({ tool: 85, general: 0, developer: 15, revenue: 15, calls: 3 })
  })

  it.each([
    ['charges that the buyer cannot pay', { costCents: 500 }, 402],
    ['repeats of one charge', { idempotencyKey: 'call-0001' }, 200],
  ])('%s do not use up the plan limit', async (_name, extra, status) => {
    await setup({ tool: 100 })
    limitToTwoCalls()
    for (let i = 0; i < 5; i++) expect((await charge(5, extra)).status).toBe(status)
    const check = await checkKey()
    expect(check.status).toBe(200)
  })

  it('calls that the fraud check scores high still use up the plan limit', async () => {
    await setup({ tool: 100 })
    limitToTwoCalls()
    const high = { flagged: true, reasons: [], signals: [], riskScore: 100 }
    vi.mocked(detectFraud).mockResolvedValueOnce(high).mockResolvedValueOnce(high)
    await charge(5)
    await charge(5)
    const check = await checkKey()
    expect([check.status, (await check.json()).code]).toEqual([429, 'RATE_LIMIT_EXCEEDED'])
  })

  it.each([
    ['/sdk/meter', meter],
    ['/sdk/meter-with-metadata', meterWithMetadata],
  ])("%s: an address over its limit is charged with a valid key, and refused without one", async (_name, route) => {
    await setup({ tool: 100 })
    await checkKey()
    vi.mocked(checkRateLimit).mockResolvedValue(REFUSED)
    expect((await charge(5, {}, route)).status).toBe(200)
    const after = { tool: 95, general: 0, developer: 5, revenue: 5, calls: 1 }
    expect(await money()).toEqual(after)

    expect((await charge(5, { consumerId: OTHER_BUYER }, route)).status).toBe(429) // not this key's buyer
    await pg.exec("UPDATE api_keys SET status = 'revoked'")
    expect((await charge(5, {}, route)).status).toBe(429)
    await pg.exec('DELETE FROM api_keys')
    expect((await charge(5, {}, route)).status).toBe(429)
    expect(await money()).toEqual(after)
  })

  it.each([
    ['/sdk/meter', meter],
    ['/sdk/meter-with-metadata', meterWithMetadata],
  ])('%s: above the address limit, keys that did not pass the key check reach neither the body nor the database', async (_name, route) => {
    await setup({ tool: 100 })
    const attempt = async (key: string) => {
      const sent = request('/api/sdk/meter', call)
      sent.headers.set('x-api-key', key)
      return [(await route(sent)).status, sent.bodyUsed]
    }
    const query = vi.spyOn(PGlite.prototype, 'query')
    const queries = async (keys: string[], expected: [number, boolean]) => {
      query.mockClear()
      for (const key of keys) expect(await attempt(key)).toEqual(expected)
      return query.mock.calls.length
    }
    const invented = Array.from({ length: 50 }, (_, i) => `sg_live_an_invented_key_${i}`)
    vi.mocked(checkRateLimit).mockResolvedValue(REFUSED)
    expect(await queries([...invented, 'short', KEY], [429, false])).toBe(0) // the valid key was not checked yet

    vi.mocked(checkRateLimit).mockResolvedValue(ALLOWED)
    for (const apiKey of invented) await validateKey(request('/api/sdk/validate-key', { apiKey, toolSlug: 'my-tool' }))
    await checkKey()
    vi.mocked(checkRateLimit).mockResolvedValue(REFUSED)
    expect(await queries(invented, [429, false])).toBe(0)

    await pg.exec("UPDATE api_keys SET status = 'revoked'")
    expect(await queries([KEY], [429, true])).toBe(1)
    expect(await queries(Array(20).fill(KEY), [429, false])).toBe(0)
    query.mockRestore()
    expect(await money()).toMatchObject({ tool: 100, developer: 0, calls: 0 })
  })

  it.each([
    ['/sdk/meter', meter],
    ['/sdk/meter-with-metadata', meterWithMetadata],
  ])('%s: above the address limit, a buyer has room for 1,000 requests a minute from there that make no charge', async (_name, route) => {
    await setup({ tool: 100 })
    await checkKey()
    vi.mocked(checkRateLimit).mockResolvedValue(REFUSED)
    const send = async (body: unknown) => {
      const sent = request('/api/sdk/meter', body)
      return [(await route(sent)).status, sent.bodyUsed]
    }
    const uncharged: [unknown, number][] = [
      [{ ...call, consumerId: OTHER_BUYER }, 429], // another buyer
      [{ ...call, toolId: OTHER_BUYER }, 429], // another tool
      [{ ...call, costCents: 0 }, 429],
      [{ ...call, costCents: 500 }, 402], // more than the buyer has
      [{ ...call, costCents: 'five' }, 422],
    ]
    for (let i = 0; i < 999; i++) {
      const [body, status] = uncharged[i % uncharged.length]
      expect(await send(body)).toEqual([status, true])
    }
    for (let i = 0; i < 5; i++) expect(await send(call)).toEqual([200, true]) // charges take no room
    expect(await send(uncharged[0][0])).toEqual([429, true]) // the 1,000th

    const query = vi.spyOn(PGlite.prototype, 'query')
    for (const [body] of [...uncharged, ...uncharged]) expect(await send(body)).toEqual([429, false])
    expect(query).not.toHaveBeenCalled()
    query.mockRestore()
    // A new key check makes no room, nor does another key of this buyer. Another buyer has their own room.
    const others = [BUYER, OTHER_BUYER].map((buyer) => ({ buyer, apiKey: `${KEY}_of_${buyer}` }))
    vi.mocked(checkRateLimit).mockResolvedValue(ALLOWED)
    expect((await checkKey()).status).toBe(200)
    for (const { buyer, apiKey } of others) {
      await pg.exec(`INSERT INTO api_keys (id, consumer_id, tool_id, key_hash, last_used_at) VALUES (gen_random_uuid(), '${buyer}', '${TOOL}', '${apiKey}', now())`)
      expect((await validateKey(request('/api/sdk/validate-key', { apiKey, toolSlug: 'my-tool' }))).status).toBe(200)
    }
    vi.mocked(checkRateLimit).mockResolvedValue(REFUSED)
    expect(await send(call)).toEqual([429, false])
    for (const { buyer, apiKey } of others) {
      const sent = request('/api/sdk/meter', call)
      sent.headers.set('x-api-key', apiKey)
      expect([(await route(sent)).status, sent.bodyUsed]).toEqual([429, buyer === OTHER_BUYER])
    }
    // A busy tool at another address still charges this buyer.
    const elsewhere = request('/api/sdk/meter', call)
    elsewhere.headers.set('x-real-ip', '198.51.100.7')
    expect((await route(elsewhere)).status).toBe(200)
    redis.now += 60
    expect(await send(call)).toEqual([200, true])
    expect(await money()).toMatchObject({ tool: 65, developer: 35, calls: 7 })
  }, 20_000)

  /** Takes every place that is left, and returns how many there were. */
  const takeAll = async () => {
    let taken = 0
    while (taken < 1100 && (await admitCheckedKey(KEY, '203.0.113.9'))) taken++
    return taken
  }

  it.each([
    ['/sdk/meter', meter],
    ['/sdk/meter-with-metadata', meterWithMetadata],
  ])('%s: a request that is still running when its minute ends makes no extra room in the next one', async (_name, route) => {
    await setup({ tool: 1000 })
    await checkKey()
    vi.mocked(checkRateLimit).mockResolvedValue(REFUSED)
    /** Ends the minute after the next command, when `then` runs before the request goes on. */
    const endMinute = (then?: () => unknown) => {
      redis.afterCommand = async () => {
        redis.afterCommand = undefined
        redis.now += 60
        await then?.()
      }
    }
    expect(await takeAll()).toBe(1000)
    endMinute()
    const atTheEnd = await Promise.all(Array.from({ length: 20 }, () => charge(5, {}, route)))
    expect(atTheEnd.map(({ status }) => status).sort()).toEqual([...Array(19).fill(200), 429]) // one came before the end
    expect(await takeAll()).toBe(1000) // the 19 charges gave theirs back

    redis.now += 60
    endMinute(() => admitCheckedKey(KEY, '203.0.113.9')) // another request opens the next minute
    expect((await charge(5, {}, route)).status).toBe(200)
    expect(await takeAll()).toBe(999)

    redis.now += 60
    endMinute()
    expect((await charge(5, {}, route)).status).toBe(200) // nobody has opened the next one
    expect(await takeAll()).toBe(1000)
  }, 20_000)

  it.each([
    ['/sdk/meter', meter],
    ['/sdk/meter-with-metadata', meterWithMetadata],
  ])('%s: a place is taken once and given back once, also if the Redis client sends each command twice', async (_name, route) => {
    await setup({ tool: 100 })
    await checkKey()
    vi.mocked(checkRateLimit).mockResolvedValue(REFUSED)
    redis.sendsTwice = true
    for (let i = 0; i < 999; i++) await admitCheckedKey(KEY, '203.0.113.9')
    for (let i = 0; i < 3; i++) expect((await charge(5, {}, route)).status).toBe(200) // each takes the last place and gives it back
    expect(await takeAll()).toBe(1)
    expect((await charge(5, {}, route)).status).toBe(429)
    expect(await money()).toMatchObject({ tool: 85, developer: 15, calls: 3 })
  }, 20_000)

  it.each([
    ['a valid key', 200, ALLOWED],
    ['a buyer above the plan limit', 429, REFUSED],
  ])('/sdk/validate-key: %s gets its %i also if Redis never confirms the record of the key', async (_name, status, limit) => {
    await setup({ tool: 100 })
    vi.mocked(checkTieredRateLimit).mockResolvedValue(limit)
    redis.afterCommand = () => new Promise(() => {})
    const reply = await Promise.race([checkKey(), new Promise<undefined>((done) => setTimeout(done, 3_000))])
    expect(reply?.status).toBe(status)
  }, 20_000)

  it.each([
    ['/sdk/meter', 'stalls', meter, () => new Promise<never>(() => {})],
    ['/sdk/meter', 'fails', meter, () => Promise.reject(new Error('no Redis'))],
    ['/sdk/meter-with-metadata', 'stalls', meterWithMetadata, () => new Promise<never>(() => {})],
    ['/sdk/meter-with-metadata', 'fails', meterWithMetadata, () => Promise.reject(new Error('no Redis'))],
  ])('%s: a caller that tries again without a reply charges once, if Redis %s after the charge', async (_name, what, route, outcome) => {
    await setup({ tool: 100 })
    await checkKey()
    vi.mocked(checkRateLimit).mockResolvedValue(REFUSED)
    redis.afterCommand = (command) => (command === TAKE_PLACE ? undefined : outcome())
    if (what === 'stalls') vi.mocked(checkTieredRateLimit).mockImplementation(outcome) // it takes a failure for "not reached"
    const statuses: (number | undefined)[] = []
    while (statuses.length < 3 && statuses.at(-1) !== 200) {
      const reply = await Promise.race([charge(5, {}, route), new Promise<undefined>((done) => setTimeout(done, 2_500))])
      statuses.push(reply?.status)
    }
    expect(await money()).toEqual({ tool: 95, general: 0, developer: 5, revenue: 5, calls: 1 })
    expect(statuses).toEqual([200])
  }, 20_000)

  it.each([
    ['/sdk/meter', meter],
    ['/sdk/meter-with-metadata', meterWithMetadata],
  ])('%s: above the address limit, a request that Redis answers too late is refused, not charged after the caller gave up', async (_name, route) => {
    await setup({ tool: 100 })
    await checkKey()
    vi.mocked(checkRateLimit).mockResolvedValue(REFUSED)
    const before = await money()
    redis.afterCommand = () => new Promise((done) => setTimeout(done, 1_500))
    const sent = request('/api/sdk/meter', call)
    expect([(await route(sent)).status, sent.bodyUsed]).toEqual([429, false])
    await new Promise((done) => setTimeout(done, 700)) // Redis has answered now
    expect(await money()).toEqual(before)
  }, 20_000)

  it('refuses what moves no money: free calls and test calls above a limit, and requests without a key', async () => {
    await setup({ tool: 100 })
    const before = await money()
    await checkKey()
    const over = async (call: Promise<Response>) => expect((await call).status).toBe(429)
    vi.mocked(checkRateLimit).mockResolvedValue(REFUSED)
    for (const route of [meter, meterWithMetadata]) {
      await over(charge(0, {}, route))
      await over(route(new NextRequest('http://localhost/api', { method: 'POST', body: '{' }))) // answered before the body is read
    }
    vi.mocked(checkRateLimit).mockResolvedValue(ALLOWED)
    vi.mocked(checkTieredRateLimit).mockResolvedValue(REFUSED)
    await over(charge(0))
    await pg.exec('UPDATE api_keys SET is_test_key = true')
    await over(charge(5, { isTestKey: true }))
    expect(await money()).toEqual(before)
  })

  it('the SDK: every answered call is charged, and the next key check refuses the buyer before the tool runs', async () => {
    await setup({ tool: 100 })
    limitToTwoCalls()
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const req = new NextRequest(url, { method: 'POST', headers: init.headers, body: init.body as string })
      if (url.endsWith('/validate-key')) return validateKey(req)
      return url.endsWith('/meter') ? meter(req) : new Response('{}')
    })
    const tool = vi.fn(async () => 'result')
    const start = () => settlegrid.init({ toolSlug: 'my-tool', pricing: { defaultCostCents: 5 } }).wrap(tool)
    const call = start()
    for (let i = 0; i < 3; i++) expect(await call({}, { headers: { 'x-api-key': KEY } })).toBe('result') // the key check is saved
    const after = { tool: 85, general: 0, developer: 15, revenue: 15, calls: 3 }
    expect(await money()).toEqual(after)

    await expect(start()({}, { headers: { 'x-api-key': KEY } })).rejects.toBeInstanceOf(RateLimitedError)
    expect(tool).toHaveBeenCalledTimes(3)
    expect(await money()).toEqual(after)
  })

  it.each([
    ['/sdk/meter', meter],
    ['/sdk/meter-with-metadata', meterWithMetadata],
  ])('%s: logs a charge that is refused after the call, with its reason', async (_name, route) => {
    await setup({ tool: 4 })
    vi.mocked(logger.warn).mockClear()
    expect((await charge(5, {}, route)).status).toBe(402)
    const about = { toolId: TOOL, consumerId: BUYER, costCents: 5, code: 'INSUFFICIENT_CREDITS' }
    expect(logger.warn).toHaveBeenCalledWith('sdk.charge_refused', about)
  })
})

describe('the SDK, for a buyer at their spending limit', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const pricing = { defaultCostCents: 5 }
  const limitsReached: [string, { tool: number; general?: number }][] = [
    ['tool credit', { tool: 100 }],
    ['general credit', { tool: 0, general: 100 }],
  ]
  /** Sends the SDK's requests to the real routes, for a buyer with 4 cents left of a limit. */
  async function start(credit: { tool: number; general?: number }) {
    await setup(credit)
    await setLimit({ limit: 100, spent: 96 })
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const req = new NextRequest(url, { method: 'POST', headers: init.headers, body: init.body as string })
      if (url.endsWith('/validate-key')) return validateKey(req)
      return url.endsWith('/meter') ? meter(req) : new Response('{}')
    })
  }

  it.each(limitsReached)('sg.wrap() refuses the call before the tool runs (%s)', async (_name, credit) => {
    await start(credit)
    const before = await money()
    const tool = vi.fn(async () => 'result')
    const call = settlegrid.init({ toolSlug: 'my-tool', pricing }).wrap(tool)
    await expect(call({}, { headers: { 'x-api-key': KEY } })).rejects.toBeInstanceOf(InsufficientCreditsError)
    expect(tool).not.toHaveBeenCalled()
    expect(await money()).toEqual(before)
  })

  it.each(limitsReached)('settlegridMiddleware() refuses the call before the tool runs (%s)', async (_name, credit) => {
    await start(credit)
    const before = await money()
    const tool = vi.fn(() => new Response('result'))
    const run = settlegridMiddleware({ toolSlug: 'my-tool', pricing })
    const reply = await run(new Request('https://tool.example/search', { headers: { 'x-api-key': KEY } }), tool)
    expect(reply.status).toBe(402)
    expect(tool).not.toHaveBeenCalled()
    expect(await money()).toEqual(before)
  })

  it('runs and charges the call after the limit is raised', async () => {
    await start({ tool: 100 })
    await pg.exec('UPDATE consumer_tool_balances SET spending_limit_cents = 101')
    const call = settlegrid.init({ toolSlug: 'my-tool', pricing }).wrap(async () => 'result')
    expect(await call({}, { headers: { 'x-api-key': KEY } })).toBe('result')
    expect(await money()).toMatchObject({ tool: 95, developer: 5, calls: 1 })
    expect(await period()).toMatchObject({ spent: 101 })
  })
})

describe('an Express app that `settlegrid add` converted', () => {
  // The CLI's recorded output: GET /users/:id at 1 cent, on real Express, with the real SDK and routes.
  const converted = '../../../../../../packages/settlegrid-cli/src/transforms/__testfixtures__/rest-express.after.ts'
  const paid = { tool: 9, general: 0, developer: 1, revenue: 1, calls: 1 }
  it.each([
    ['one call moves the price once', KEY, 200, [200], paid],
    ['a charge whose reply is lost is sent again, and moves money once', KEY, 200, [503, 200], paid],
    ['a refused debit gives the developer nothing', KEY, 200, [402], { tool: 0, general: 0, developer: 0, revenue: 0, calls: 0 }],
    ['an unknown key moves nothing', 'unknown', 401, [], { tool: 10, general: 0, developer: 0, revenue: 0, calls: 0 }],
  ])('%s', async (_name, key, status, expected, after) => {
    await setup({ tool: 10, pricing: null })
    await pg.exec("UPDATE tools SET slug = 'rest-express'")
    const charges: number[] = []
    const call = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const req = new NextRequest(url, { method: 'POST', headers: init.headers, body: init.body as string })
      if (url.endsWith('/validate-key')) return validateKey(req)
      if (!url.endsWith('/meter')) return new Response('{}')
      // The buyer's credit is spent elsewhere after the key check.
      if (expected[0] === 402) await pg.exec('UPDATE consumer_tool_balances SET balance_cents = 0')
      const reply = await meter(req)
      charges.push(expected[charges.length] === 503 ? 503 : reply.status)
      return charges.at(-1) === 503 ? new Response('{}', { status: 503 }) : reply
    })
    const { default: express } = await vi.importActual<{ default: () => RequestListener }>('express')
    // The sample listens on port 3000: take a free port instead.
    const app = Object.assign(express(), { listen: () => server.listen(0, '127.0.0.1') })
    const server: Server = createServer(app)
    vi.doMock('express', () => ({ default: () => app }))
    vi.resetModules()
    try {
      await import(/* @vite-ignore */ converted)
      await vi.waitFor(() => expect(server.listening).toBe(true))
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/users/7`
      expect((await call(url, { headers: { 'x-api-key': key } })).status).toBe(status)
      await vi.waitFor(() => expect(charges).toEqual(expected), 5_000) // the reply is sent before the charge
      expect(await money()).toEqual(after)
    } finally {
      server.close()
      vi.doUnmock('express')
      vi.unstubAllGlobals()
    }
  })
})

describe('the price of one SDK call', () => {
  const key = { 'x-api-key': KEY }
  /** Sends the SDK's requests to the real routes, for a tool that publishes PRICE (5 cents). */
  async function start(credit: { tool?: number; general?: number }) {
    await setup(credit)
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const req = new NextRequest(url, { method: 'POST', headers: init.headers, body: init.body as string })
      if (url.endsWith('/validate-key')) return validateKey(req)
      return url.endsWith('/meter') ? meter(req) : new Response('{}')
    })
  }
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    ['above the default', 50, { tool: 50, general: 0, developer: 50, revenue: 50, calls: 1 }],
    ['free', 0, { tool: 100, general: 0, developer: 0, revenue: 0, calls: 1 }],
  ])('sg.wrap() costCents moves that amount: %s', async (_name, costCents, after) => {
    await start({ tool: 100 })
    const sg = settlegrid.init({ toolSlug: 'my-tool', debug: true, pricing: { defaultCostCents: 5 } })
    expect(await sg.wrap(async () => 'result', { costCents })({}, { headers: key })).toBe('result')
    expect(await money()).toEqual(after)
  })

  // 7 units cost 5 x 1 + 2 x 2 = 9 cents by these tiers.
  const tiered = {
    model: 'tiered' as const,
    defaultCostCents: 5,
    tiers: [{ upTo: 5, costCents: 1 }, { upTo: 100, costCents: 2 }],
  }
  it.each<[string, number, number | undefined, object]>([
    ['3 a unit', 100, 3, { tool: 79, general: 0, developer: 21, revenue: 21, calls: 1 }],
    ['0, with less credit than the tiers ask', 8, 0, { tool: 8, general: 0, developer: 0, revenue: 0, calls: 1 }],
    ['none given, so the tiers apply', 100, undefined, { tool: 91, general: 0, developer: 9, revenue: 9, calls: 1 }],
  ])('tiered pricing with sg.wrap() costCents: %s', async (_name, credit, costCents, after) => {
    await start({ tool: credit })
    const sg = settlegrid.init({ toolSlug: 'my-tool', debug: true, pricing: tiered })
    expect(await sg.wrap(async () => 'result', { costCents, units: 7 })({}, { headers: key })).toBe('result')
    expect(await money()).toEqual(after)
  })

  it.each<[string, number, Record<string, unknown>, unknown]>([
    ['the credit', 20, {}, InsufficientCreditsError],
    ['the budget cap', 100, { 'settlegrid-max-cost-cents': 20 }, BudgetExceededError],
  ])('tiered pricing: a wrapped price over %s stops the call, and no money moves', async (_name, credit, metadata, error) => {
    await start({ tool: credit })
    const before = await money()
    const tool = vi.fn(async () => 'result')
    const sg = settlegrid.init({ toolSlug: 'my-tool', debug: true, pricing: tiered })
    const call = sg.wrap(tool, { costCents: 3, units: 7 })
    await expect(call({}, { headers: key, metadata })).rejects.toBeInstanceOf(error)
    expect(tool).not.toHaveBeenCalled()
    expect(await money()).toEqual(before)
  })

  it('general credit does not pay a wrapped price above the published one, and the tool does not run', async () => {
    await start({ general: 100 })
    const before = await money()
    const tool = vi.fn(async () => 'result')
    const sg = settlegrid.init({ toolSlug: 'my-tool', debug: true, pricing: { defaultCostCents: 5 } })
    await expect(sg.wrap(tool, { costCents: 6 })({}, { headers: key })).rejects.toBeInstanceOf(InsufficientCreditsError)
    expect(tool).not.toHaveBeenCalled()
    expect(await money()).toEqual(before)
  })

  it.each(['/api/analyze', '/api/ANALYZE', '/api/analyze/'])(
    'settlegridMiddleware() charges the price of analyze for %s',
    async (path) => {
      await start({ tool: 100 })
      const pricing = { defaultCostCents: 1, methods: { analyze: { costCents: 20 } } }
      const run = settlegridMiddleware({ toolSlug: 'my-tool', debug: true, pricing })
      const reply = await run(new Request(`https://tool.example${path}`, { headers: key }), () => new Response('result'))
      expect(await reply.text()).toBe('result')
      expect(await money()).toEqual({ tool: 80, general: 0, developer: 20, revenue: 20, calls: 1 })
      expect((await pg.query('SELECT method FROM invocations')).rows).toEqual([{ method: 'analyze' }])
    },
  )
})
