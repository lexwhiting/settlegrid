/**
 * Earnings that were paid from granted credit are credited like any other, but stay out of
 * payouts until an admin approves them. Real routes, payout processor and queries on a PostgreSQL
 * server of its own, with a test-only SQL fixture. Sign-in, Stripe, Redis, email and the tool's server are stand-ins.
 */
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { drizzle } from 'drizzle-orm/postgres-js'
import { NextRequest } from 'next/server'
import { startPostgres } from '@/test-utils/real-postgres'

const H = vi.hoisted(() => ({
  db: null as unknown,
  store: new Map<string, string>(),
  /** The tool's own server answers 503, so that the proxy uses its other one. */
  isDown: false,
  signedIn: { id: '', email: '', verifiedEmail: '', emailAutoConfirmSuspected: false },
  transfer: vi.fn(),
  /** What the platform's own Stripe account holds. */
  available: 0,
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
vi.mock('@/lib/feature-switches', () => ({ SWITCHES: { academicCredit: false, referralCredit: false, reroute: true } })) // rerouting is off for now
vi.mock('@/lib/crypto', () => ({ apiKeyHashCandidates: (key: string) => [key] }))
vi.mock('@/lib/fraud', () => ({
  isIpBlocked: async () => false,
  trackFailedAuth: async () => {},
  detectFraud: async () => ({ flagged: false, riskScore: 0, signals: [], reasons: [] }),
  areKeyChecksRefused: async () => false,
  areKeyChecksRefusedInRedis: async () => false,
  refuseKeyChecks: async () => {},
  claimDailyWarning: async () => false,
  REFUSED_SECONDS: 60,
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
  sendEmail: async () => true,
  suspiciousActivityEmail: () => ({}),
  payoutNotificationEmail: () => ({ subject: 's', html: 'h' }),
}))
vi.mock('@/lib/notifications', () => ({ sendNotificationEmail: async () => {} }))
vi.mock('@/lib/middleware/auth', () => ({
  requireConsumer: async () => H.signedIn,
  requireDeveloper: async () => H.signedIn,
}))
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => 'ok' }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('stripe', () => ({ default: vi.fn(() => ({
    transfers: { create: H.transfer },
    balance: { retrieve: async () => ({ available: [{ currency: 'usd', amount: H.available }] }) },
  })) }))
vi.mock('@/lib/safe-egress', () => ({
  SsrfBlockedError: class SsrfBlockedError extends Error {},
  assertSafeUrlSync: () => {},
  safeFetch: async (url: string) =>
    H.isDown && !url.includes('backup') ? new Response('down', { status: 503 }) : Response.json({ ok: true }),
}))

import { POST as proxy } from '@/app/api/proxy/[slug]/route'
import { POST as meter } from '@/app/api/sdk/meter/route'
import { GET as payoutCron } from '@/app/api/cron/process-payouts/route'
import { processPayout } from '@/lib/payouts/process'

const id = (group: number, n: number) => `${group}0000000-0000-4000-8000-00000000000${n}`
const [DEV, OTHER_DEV, TOOL, OTHER_TOOL, BUYER, KEY_ID] = [id(1, 1), id(1, 2), id(2, 1), id(2, 2), id(3, 1), id(4, 1)]
const ADMIN = 'admin@example.com'
let server: Awaited<ReturnType<typeof startPostgres>>
const pg = {
  exec: (text: string) => server.client.unsafe(text),
  query: async <T,>(text: string) => ({ rows: (await server.client.unsafe(text)) as unknown as T[] }),
}

beforeAll(async () => {
  vi.stubEnv('ADMIN_EMAILS', ADMIN)
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fake')
  server = await startPostgres()
  H.db = drizzle(server.client)
  const row = `id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz`
  await pg.exec(`
    CREATE TABLE developers (${row}, slug text, email text, name text, stripe_connect_id text,
      stripe_connect_status text DEFAULT 'active', balance_cents int DEFAULT 0, payout_minimum_cents int DEFAULT 100,
      tier text DEFAULT 'free', is_founding_member boolean DEFAULT false);
    ${readFileSync('drizzle/0019_earnings_under_review.sql', 'utf8')}
    CREATE TABLE tools (${row}, developer_id uuid, slug text, name text, status text DEFAULT 'active', category text,
      proxy_endpoint text, pricing_config jsonb, total_invocations int DEFAULT 0, total_revenue_cents int DEFAULT 0,
      verified boolean DEFAULT true);
    CREATE TABLE consumers (${row}, email text, global_balance_cents int DEFAULT 0, academic_granted_at timestamptz);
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
    CREATE TABLE processed_webhook_events (event_id text PRIMARY KEY, source text, event_type text, processed_at timestamptz DEFAULT now());
  `)
}, 60_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await server?.stop()
})

/** A 200-cent tool, another tool in the same category, and a buyer with 1,000 cents of general credit. */
async function setup(opts: { granted: boolean; toolCredit?: number; cache?: boolean }) {
  H.store.clear()
  H.isDown = false
  H.available = 400
  H.transfer.mockReset().mockResolvedValue({ id: 'tr_1' })
  const pricing = JSON.stringify({ defaultCostCents: 200, ...(opts.cache ? {} : { cacheTtlSeconds: 0 }) })
  await pg.exec(`
    TRUNCATE developers, tools, consumers, consumer_tool_balances, api_keys, invocations, payouts, audit_logs, processed_webhook_events;
    INSERT INTO developers (id, slug, email, stripe_connect_id) VALUES
      ('${DEV}', 'dev', 'dev@example.com', 'acct_1'), ('${OTHER_DEV}', 'other', 'other@example.com', 'acct_2');
    INSERT INTO tools (id, developer_id, slug, name, category, proxy_endpoint, pricing_config) VALUES
      ('${TOOL}', '${DEV}', 'demo', 'Demo', 'search', 'https://main.example', '${pricing}'),
      ('${OTHER_TOOL}', '${OTHER_DEV}', 'backup', 'Backup', 'search', 'https://backup.example', '{}');
    INSERT INTO consumers (id, email, global_balance_cents, academic_granted_at) VALUES
      ('${BUYER}', 'buyer@example.com', 1000, ${opts.granted ? 'now()' : 'NULL'});
    INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents) VALUES ('${BUYER}', '${TOOL}', ${opts.toolCredit ?? 0});
    INSERT INTO api_keys (id, consumer_id, tool_id, key_hash, last_used_at) VALUES ('${KEY_ID}', '${BUYER}', '${TOOL}', 'sg_live_review_test_key', now());
  `)
}

const post = (body: object, headers: Record<string, string> = {}) =>
  new NextRequest('https://settlegrid.ai/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'sg_live_review_test_key', ...headers },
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
const viaOtherTool = async () => {
  H.isDown = true
  const reply = await viaProxy()
  H.isDown = false
  return reply
}

/** The developer's balance, and the part of it that waits for a review. */
const earnings = async () =>
  (await pg.query<{ e: number[] }>(`SELECT ARRAY[balance_cents, under_review_cents] e FROM developers WHERE id = '${DEV}'`)).rows[0].e
const credit = async () => (await pg.query<{ v: number }>(`SELECT global_balance_cents v FROM consumers`)).rows[0].v
/** What Stripe was asked to send, before the platform's share. */
const sent = async () => (await pg.query<{ v: number }>('SELECT amount_cents + platform_fee_cents v FROM payouts ORDER BY created_at')).rows.map((p) => p.v)
const signIn = (email: string, who = BUYER) => {
  H.signedIn = { id: who, email, verifiedEmail: email, emailAutoConfirmSuspected: false }
}
const pay = () => processPayout({ developerId: DEV, trigger: 'manual' })
/** Loaded when used, so that the other tests also run against code without it. */
const approve = async (expectedCents: number, headers: Record<string, string> = {}) => {
  const { POST } = await import('@/app/api/admin/earnings-review/route')
  return POST(
    new NextRequest('https://settlegrid.ai/', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: `developerId=${DEV}&expectedCents=${expectedCents}`,
    }),
  )
}
const approvals = async () =>
  (await pg.query(`SELECT developer_id, resource_id, details FROM audit_logs WHERE action = 'earnings_review.approve'`)).rows

beforeEach(() => signIn(ADMIN))

describe.each([
  ['the SDK', viaSdk, 1],
  ['the proxy', viaProxy, 1],
  ['the proxy, answered from its cache', viaCache, 2],
  ['the proxy, answered by another tool', viaOtherTool, 1],
] as const)('a call through %s', (_name, call, charged) => {
  const cache = call === viaCache
  const total = 200 * charged

  it('paid from the general credit of a buyer who was granted credit is credited, but not paid out', async () => {
    await setup({ granted: true, cache })
    expect((await call()).status).toBe(200)
    expect([await credit(), (await earnings())[0]]).toEqual([1000 - total, total])
    expect(await pay()).toMatchObject({ ok: false, errorCode: 'BELOW_MINIMUM' })
    expect(H.transfer).not.toHaveBeenCalled()
    expect(await earnings()).toEqual([total, total])
  })

  it.each([
    ['general credit of a buyer who was not', { granted: false }],
    ['credit bought for the tool, whoever the buyer is', { granted: true, toolCredit: 1000 }],
  ])('paid from the %s can be paid out at once', async (_what, opts) => {
    await setup({ ...opts, cache })
    expect((await call()).status).toBe(200)
    expect(await earnings()).toEqual([total, 0])
    expect((await pay()).ok).toBe(true)
    expect([await sent(), await earnings()]).toEqual([[total], [0, 0]])
  })
})

describe('earnings under review', () => {
  /** 600 cents earned, of which 400 wait for a review. */
  async function earn() {
    await setup({ granted: true, toolCredit: 200 })
    for (const call of [viaSdk, viaSdk, viaProxy]) expect((await call()).status).toBe(200)
    expect(await earnings()).toEqual([600, 400])
  }

  it.each([
    ['by hand', () => pay()],
    ['by the daily run', () => payoutCron(post({}))],
  ] as const)('stay in the balance when the rest is paid out %s, and follow once they are approved', async (_how, payOut) => {
    await earn()
    H.available = 200 // enough for the part that is paid out
    await payOut()
    expect([await sent(), await earnings()]).toEqual([[200], [400, 400]])
    await payOut()
    expect(await sent()).toEqual([200])

    H.available = 400
    // The daily run leaves a day between two payouts.
    await pg.exec(`UPDATE payouts SET created_at = now() - interval '2 days'`)
    expect((await approve(400)).status).toBe(303)
    expect(await earnings()).toEqual([400, 0])
    await payOut()
    expect([await sent(), await earnings()]).toEqual([[200, 400], [0, 0]])
  })

  it('stay under review when Stripe refuses the payout of the rest', async () => {
    await earn()
    H.transfer.mockRejectedValue(Object.assign(new Error('refused'), { type: 'StripeInvalidRequestError' }))
    expect((await pay()).ok).toBe(false)
    expect(await earnings()).toEqual([600, 400])
  })

  it('are named when the rest is below the minimum payout', async () => {
    await earn()
    await pg.exec('UPDATE developers SET payout_minimum_cents = 500')
    expect(await pay()).toMatchObject({
      errorCode: 'BELOW_MINIMUM',
      errorMessage: 'Balance ($2.00) is below the minimum payout threshold ($5.00). Another $4.00 waits for a review.',
    })
    await payoutCron(post({}))
    expect(await sent()).toEqual([])
  })

  it('never make the payout negative when the balance is smaller', async () => {
    await earn()
    await pg.exec('UPDATE developers SET balance_cents = 300')
    expect(await pay()).toMatchObject({ ok: false, errorCode: 'BELOW_MINIMUM' })
    expect(await earnings()).toEqual([300, 400])
  })

  it('are approved by an admin only, and only in the amount that the admin saw', async () => {
    await earn()
    signIn('dev@example.com', DEV)
    expect((await approve(400)).status).toBe(403)
    signIn(ADMIN)
    expect((await approve(400, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    await approve(200)
    expect([await earnings(), await approvals()]).toEqual([[600, 400], []])

    await Promise.all([approve(400), approve(400)])
    expect([await earnings(), await approvals()]).toEqual([
      [600, 0],
      [{ developer_id: BUYER, resource_id: DEV, details: { approvedCents: 400 } }],
    ])
  })

  it('are not approved when the audit log cannot be written', async () => {
    await earn()
    await pg.exec('ALTER TABLE audit_logs RENAME TO audit_logs_gone')
    expect((await approve(400)).status).toBe(500)
    await pg.exec('ALTER TABLE audit_logs_gone RENAME TO audit_logs')
    expect(await earnings()).toEqual([600, 400])
  })

  it('stay in the balance when calls are paid while a payout runs', async () => {
    for (let round = 0; round < 5; round++) {
      await earn()
      const [paid, ...replies] = await Promise.all([pay(), viaSdk(), viaProxy(), viaSdk()])
      expect([paid.ok, ...replies.map((r) => r.status)]).toEqual([true, 200, 200, 200])
      expect([await sent(), await earnings()]).toEqual([[200], [1000, 1000]])
    }
  })

  it('that come in while an admin approves are not approved unseen', async () => {
    for (let round = 0; round < 5; round++) {
      await earn()
      await Promise.all([viaSdk(), approve(400), viaProxy()])
      const isApproved = (await approvals()).length === 1
      const [balance, waiting] = await earnings()
      expect(balance).toBe(1000)
      // Approved before both calls, or not at all, since the amount was another one by then.
      expect(waiting).toBe(isApproved ? 400 : 800)
    }
  })

  it('are listed with the largest amount first', async () => {
    await earn()
    await pg.exec(`UPDATE developers SET under_review_cents = 900 WHERE id = '${OTHER_DEV}'`)
    const { listEarningsUnderReview } = await import('@/lib/earnings-review')
    expect(await listEarningsUnderReview()).toEqual([
      { developerId: OTHER_DEV, developerEmail: 'other@example.com', cents: 900 },
      { developerId: DEV, developerEmail: 'dev@example.com', cents: 400 },
    ])
  })
})
