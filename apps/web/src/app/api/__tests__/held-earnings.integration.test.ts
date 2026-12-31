/**
 * Credit offers are closed, a failing tool's request stays with that tool, and earnings from
 * granted credit wait for an admin. Real routes, payout processor and queries on pglite, with
 * a test-only SQL fixture. Sign-in, Stripe, Redis, email and the tools' servers are stand-ins.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'

const H = vi.hoisted(() => ({
  db: null as unknown,
  store: new Map<string, string>(),
  /** Every server the proxy called, and what the tool's own server does. */
  called: [] as string[],
  tool: 'ok' as 'ok' | 'timeout' | 'unreachable' | number,
  signedIn: { id: '', email: '', verifiedEmail: '', emailAutoConfirmSuspected: false },
  transfer: vi.fn(),
  sendEmail: vi.fn(async () => true),
}))

vi.mock('@/lib/db', () => ({
  get db() {
    return H.db
  },
}))
vi.mock('@/lib/redis', () => ({
  getRedis: () => ({
    set: async (key: string, value: string, opts?: { nx?: boolean }) =>
      opts?.nx && H.store.has(key) ? null : (H.store.set(key, value), 'OK'),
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
  apiLimiter: {},
  createRateLimiter: () => ({}),
  checkRateLimit: async () => ({ success: true }),
  checkTieredRateLimit: async () => ({ success: true }),
}))
vi.mock('@/lib/email', () => ({
  sendEmail: H.sendEmail,
  suspiciousActivityEmail: () => ({}),
  payoutNotificationEmail: () => ({ subject: 's', html: 'h' }),
}))
vi.mock('@/lib/notifications', () => ({ sendNotificationEmail: async () => {} }))
vi.mock('@/lib/middleware/auth', () => ({
  requireConsumer: async () => H.signedIn,
  requireDeveloper: async () => H.signedIn,
}))
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => 'ok' }))
vi.mock('@/lib/settlement/compliance', () => ({ processDataDeletion: async () => {} }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('stripe', () => ({ default: vi.fn(() => ({ transfers: { create: H.transfer } })) }))
vi.mock('@/lib/safe-egress', () => ({
  SsrfBlockedError: class SsrfBlockedError extends Error {},
  assertSafeUrlSync: () => {},
  safeFetch: async (url: string) => {
    H.called.push(new URL(url).hostname)
    if (url.includes('backup') || H.tool === 'ok') return Response.json({ ok: true })
    if (typeof H.tool === 'string') throw Object.assign(new Error(), { name: H.tool === 'timeout' ? 'AbortError' : 'Error' })
    return new Response('down', { status: H.tool })
  },
}))

import { POST as proxy } from '@/app/api/proxy/[slug]/route'
import { POST as meter } from '@/app/api/sdk/meter/route'
import { GET as purge } from '@/app/api/cron/data-retention/route'
import { POST as academic } from '@/app/api/consumer/academic/route'
import { POST as referral } from '@/app/api/consumer/referral/apply/route'
import { processPayout } from '@/lib/payouts/process'

const id = (group: number, n: number) => `${group}0000000-0000-4000-8000-00000000000${n}`
const [DEV, OTHER_DEV, TOOL, OTHER_TOOL, BUYER, INVITER, KEY_ID] = [id(1, 1), id(1, 2), id(2, 1), id(2, 2), id(3, 1), id(3, 2), id(4, 1)]
const ADMIN = 'admin@example.com'
const pg = new PGlite()

beforeAll(async () => {
  vi.stubEnv('ADMIN_EMAILS', ADMIN)
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fake')
  H.db = drizzle(pg)
  const row = `id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz`
  await pg.exec(`
    CREATE TABLE developers (${row}, slug text, email text, name text, stripe_connect_id text,
      stripe_connect_status text DEFAULT 'active', balance_cents int DEFAULT 0, payout_minimum_cents int DEFAULT 100,
      tier text DEFAULT 'free', is_founding_member boolean DEFAULT false, log_retention_days int DEFAULT 30,
      webhook_log_retention_days int DEFAULT 7, audit_log_retention_days int DEFAULT 90);
    CREATE TABLE tools (${row}, developer_id uuid, slug text, name text, status text DEFAULT 'active', category text,
      proxy_endpoint text, pricing_config jsonb, total_invocations int DEFAULT 0, total_revenue_cents int DEFAULT 0,
      verified boolean DEFAULT true);
    CREATE TABLE consumers (${row}, email text, global_balance_cents int DEFAULT 0, academic_granted_at timestamptz,
      referral_code text, referred_by_consumer_id uuid);
    CREATE TABLE consumer_tool_balances (${row}, consumer_id uuid, tool_id uuid, balance_cents int DEFAULT 0,
      current_period_spend_cents int DEFAULT 0, spending_limit_cents int, spending_limit_period text,
      period_reset_at timestamptz);
    CREATE TABLE api_keys (${row}, consumer_id uuid, tool_id uuid, key_hash text, status text DEFAULT 'active',
      is_test_key boolean DEFAULT false, ip_allowlist jsonb, last_used_at timestamptz);
    CREATE TABLE invocations (${row}, tool_id uuid, consumer_id uuid, api_key_id uuid, method text, cost_cents int,
      latency_ms int, status text, session_id text, is_test boolean DEFAULT false, referral_code text,
      is_flagged boolean DEFAULT false, metadata jsonb);
    CREATE TABLE payouts (${row}, developer_id uuid, amount_cents int, platform_fee_cents int, stripe_transfer_id text,
      period_start timestamptz, period_end timestamptz, status text, error_message text);
    CREATE TABLE audit_logs (${row}, developer_id uuid, consumer_id uuid, action text, resource_type text,
      resource_id text, details jsonb, ip_address text, user_agent text);
    CREATE TABLE webhook_endpoints (${row}, developer_id uuid);
    CREATE TABLE tool_health_checks (${row}, checked_at timestamptz);
    CREATE TABLE conversion_events (${row});
    CREATE TABLE compliance_exports (${row}, request_type text, entity_type text, entity_id text, status text,
      result_url text, completed_at timestamptz);
  `)
}, 60_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await pg.close()
})

/** A 200-cent tool, another developer's tool in the same category, and a buyer with 1,000 cents of general credit. */
async function setup(opts: { granted: boolean; toolCredit?: number; cache?: boolean }) {
  H.store.clear()
  H.called = []
  H.tool = 'ok'
  H.sendEmail.mockClear()
  H.transfer.mockReset().mockResolvedValue({ id: 'tr_1' })
  const pricing = JSON.stringify({ defaultCostCents: 200, ...(opts.cache ? {} : { cacheTtlSeconds: 0 }) })
  await pg.exec(`
    TRUNCATE developers, tools, consumers, consumer_tool_balances, api_keys, invocations, payouts, audit_logs;
    INSERT INTO developers (id, slug, email, stripe_connect_id) VALUES
      ('${DEV}', 'dev', 'dev@example.com', 'acct_1'), ('${OTHER_DEV}', 'other', 'other@example.com', 'acct_2');
    INSERT INTO tools (id, developer_id, slug, name, category, proxy_endpoint, pricing_config) VALUES
      ('${TOOL}', '${DEV}', 'demo', 'Demo', 'search', 'https://main.example', '${pricing}'),
      ('${OTHER_TOOL}', '${OTHER_DEV}', 'backup', 'Backup', 'search', 'https://backup.example', '{}');
    INSERT INTO consumers (id, email, global_balance_cents, academic_granted_at, referral_code) VALUES
      ('${BUYER}', 'buyer@harvard.edu', 1000, ${opts.granted ? 'now()' : 'NULL'}, NULL),
      ('${INVITER}', 'inviter@example.com', 0, NULL, 'ref_1');
    INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents) VALUES ('${BUYER}', '${TOOL}', ${opts.toolCredit ?? 0});
    INSERT INTO api_keys (id, consumer_id, tool_id, key_hash) VALUES ('${KEY_ID}', '${BUYER}', '${TOOL}', 'sg_live_held_test_key');
  `)
}

const post = (body: object, headers: Record<string, string> = {}) =>
  new NextRequest('https://settlegrid.ai/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'sg_live_held_test_key', ...headers },
    body: JSON.stringify(body),
  })
let calls = 0
const viaProxy = () => proxy(post({ q: 1 }, { 'idempotency-key': `call-${++calls}` }), { params: Promise.resolve({ slug: 'demo' }) })
const viaSdk = () =>
  meter(post({ toolSlug: 'demo', consumerId: BUYER, toolId: TOOL, keyId: KEY_ID, method: 'search', costCents: 200 }))
const viaCache = async () => {
  if (H.store.size === 0) await viaProxy().then(() => new Promise((r) => setTimeout(r, 50)))
  const reply = await viaProxy()
  expect(reply.headers.get('X-SettleGrid-Cache')).toBe('HIT')
  return reply
}
const one = async (query: string) => (await pg.query<{ v: number }>(query)).rows[0]?.v
const balance = (dev = DEV) => one(`SELECT balance_cents v FROM developers WHERE id = '${dev}'`)
const credit = (buyer = BUYER) => one(`SELECT global_balance_cents v FROM consumers WHERE id = '${buyer}'`)
const MARKED = `SELECT count(*)::int v FROM invocations WHERE metadata ? 'earningsHeld'`
const signIn = (email: string, who = BUYER) => {
  H.signedIn = { id: who, email, verifiedEmail: email, emailAutoConfirmSuspected: false }
}
// Loaded when used, so that the other tests can also run against code without them.
const heldCents = async () => (await import('@/lib/held-earnings')).heldEarningsCents(DEV)
const releaseCents = async (expectedCents: number, extra: Record<string, string> = {}) => {
  const { POST: release } = await import('@/app/api/admin/held-earnings/release/route')
  const headers = { 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded', ...extra }
  const body = `developerId=${DEV}&expectedCents=${expectedCents}`
  return release(new NextRequest('https://settlegrid.ai/', { method: 'POST', headers, body }))
}
const pay = () => processPayout({ developerId: DEV, trigger: 'manual' })

beforeEach(() => signIn(ADMIN))

describe.each([
  ['the SDK', viaSdk, 1],
  ['the proxy', viaProxy, 1],
  ['the proxy, answered from its cache', viaCache, 2],
] as const)('a call through %s', (_name, call, charged) => {
  const cache = call === viaCache
  const total = 200 * charged

  it('paid from the general credit of a buyer who was granted credit waits for a review', async () => {
    await setup({ granted: true, cache })
    expect((await call()).status).toBe(200)
    expect([await credit(), await balance()]).toEqual([1000 - total, 0])
    expect(await pay()).toMatchObject({ ok: false, errorCode: 'BELOW_MINIMUM' })
    expect(H.transfer).not.toHaveBeenCalled()
    expect(await heldCents()).toBe(total)
  })

  it.each([
    ['general credit of a buyer who was not', { granted: false }],
    ['credit bought for the tool, whoever the buyer is', { granted: true, toolCredit: 1000 }],
  ])('paid from the %s is credited at once', async (_what, opts) => {
    await setup({ ...opts, cache })
    expect((await call()).status).toBe(200)
    expect([await balance(), await one(MARKED)]).toEqual([total, 0])
  })
})

describe('held earnings', () => {
  /** 400 cents held, and 200 cents credited. */
  async function heldAndCredited() {
    await setup({ granted: true, toolCredit: 200 })
    for (const call of [viaSdk, viaSdk, viaProxy]) expect((await call()).status).toBe(200)
    expect([await balance(), await heldCents()]).toEqual([200, 400])
  }

  it('do not hold back the other earnings, and are paid out once they are released', async () => {
    await heldAndCredited()
    expect(await (await import('@/lib/held-earnings')).listHeldEarnings()).toEqual([
      { developerId: DEV, developerEmail: 'dev@example.com', cents: 400, calls: 2, buyers: 1 },
    ])
    expect((await pay()).ok).toBe(true)
    expect(H.transfer.mock.calls.map(([t]) => t.amount)).toEqual([200])

    expect((await releaseCents(400)).status).toBe(303)
    expect([await balance(), await heldCents()]).toEqual([400, 0])
    expect((await pay()).ok).toBe(true)
    expect(H.transfer.mock.calls.map(([t]) => t.amount)).toEqual([200, 400])
    const { rows } = await pg.query(`SELECT resource_id, details FROM audit_logs WHERE action = 'held_earnings.release'`)
    expect(rows).toEqual([{ resource_id: DEV, details: { releasedCents: 400 } }])
  })

  it('are released once, by an admin, and only in the amount that the admin saw', async () => {
    await heldAndCredited()
    signIn('dev@example.com', DEV)
    expect((await releaseCents(400)).status).toBe(403)
    signIn(ADMIN)
    expect((await releaseCents(400, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    await releaseCents(200)
    expect([await balance(), await heldCents()]).toEqual([200, 400])

    await Promise.all([releaseCents(400), releaseCents(400)])
    expect([await balance(), await heldCents()]).toEqual([600, 0])
  })

  it('outlive the log retention period until they are released', async () => {
    await heldAndCredited()
    const old = () => pg.exec(`UPDATE invocations SET created_at = now() - interval '400 days'`)
    await old()
    expect((await purge(post({}))).status).toBe(200)
    expect([await one('SELECT count(*)::int v FROM invocations'), await heldCents()]).toEqual([2, 400])

    await releaseCents(400)
    await purge(post({}))
    expect(await one('SELECT count(*)::int v FROM invocations')).toBe(0)
  })
})

it.each([
  ['answers 500', 500 as const, 500],
  ['answers 503', 503 as const, 503],
  ['times out', 'timeout' as const, 504],
  ['cannot be reached', 'unreachable' as const, 503],
])('when a tool %s, no other tool sees the request and nobody is charged', async (_what, tool, status) => {
  await setup({ granted: false })
  H.tool = tool
  expect((await viaProxy()).status).toBe(status)
  expect(H.called).toEqual(['main.example'])
  expect([await credit(), await balance(), await balance(OTHER_DEV)]).toEqual([1000, 0, 0])

  // The failed call keeps no claim: the same request is charged once the tool is back.
  H.tool = 'ok'
  calls--
  expect((await viaProxy()).status).toBe(200)
  expect([await credit(), await balance()]).toEqual([800, 200])
})

describe('closed credit offers', () => {
  it('the academic program adds no credit and sends no email', async () => {
    await setup({ granted: false })
    signIn('buyer@harvard.edu')
    const reply = await academic(post({ email: 'buyer@harvard.edu', institutionName: 'Test University' }))
    expect([reply.status, (await reply.json()).code]).toEqual([403, 'OFFER_CLOSED'])
    expect(await credit()).toBe(1000)
    expect(await one('SELECT count(academic_granted_at)::int v FROM consumers')).toBe(0)
    expect(H.sendEmail).not.toHaveBeenCalled()
  })

  it('an invitation adds no credit on either side', async () => {
    await setup({ granted: false })
    signIn('buyer@harvard.edu')
    const reply = await referral(post({ referralCode: 'ref_1' }))
    expect([reply.status, (await reply.json()).code]).toEqual([403, 'OFFER_CLOSED'])
    expect([await credit(), await credit(INVITER)]).toEqual([1000, 0])
    expect(await one('SELECT count(referred_by_consumer_id)::int v FROM consumers')).toBe(0)
  })
})
