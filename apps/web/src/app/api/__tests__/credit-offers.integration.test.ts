/**
 * Credit offers are closed, credit packs are sold and credited at face value, and a failing
 * tool's request stays with that tool. Real routes, queries and Stripe signature check on
 * pglite, with a test-only SQL fixture. Sign-in, Stripe's checkout API, Redis, email and the
 * tools' servers are stand-ins.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'
import Stripe from 'stripe'

const H = vi.hoisted(() => ({
  db: null as unknown,
  store: new Map<string, string>(),
  /** Every server the proxy called, and what the tool's own server does. */
  called: [] as string[],
  tool: 'ok' as 'ok' | 'timeout' | 'unreachable' | number,
  signedIn: { id: '', email: '', verifiedEmail: '', emailAutoConfirmSuspected: false },
  openCheckout: vi.fn(async (_checkout: Record<string, unknown>) => ({ id: 'cs_1', url: 'https://checkout.example' })),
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
  creditPurchaseConfirmationEmail: () => ({}),
  autoRefillConfirmationEmail: () => ({}),
  paymentFailedEmail: () => ({}),
}))
vi.mock('@/lib/notifications', () => ({ sendNotificationEmail: async () => {} }))
vi.mock('@/lib/middleware/auth', () => ({ requireConsumer: async () => H.signedIn }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('stripe', async (original) => {
  const { default: RealStripe } = await original<{ default: typeof Stripe }>()
  return {
    default: class extends RealStripe {
      constructor(...args: ConstructorParameters<typeof RealStripe>) {
        super(...args)
        Object.assign(this.checkout.sessions, { create: H.openCheckout })
      }
    },
  }
})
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
import { POST as academic } from '@/app/api/consumer/academic/route'
import { POST as referral } from '@/app/api/consumer/referral/apply/route'
import { POST as buyPack } from '@/app/api/consumer/credit-packs/route'
import { POST as stripeWebhook } from '@/app/api/billing/webhook/route'

const id = (group: number, n: number) => `${group}0000000-0000-4000-8000-00000000000${n}`
const [DEV, OTHER_DEV, TOOL, OTHER_TOOL, BUYER, INVITER, KEY_ID] = [id(1, 1), id(1, 2), id(2, 1), id(2, 2), id(3, 1), id(3, 2), id(4, 1)]
const WEBHOOK_SECRET = `whsec_${randomUUID()}`
const pg = new PGlite()

beforeAll(async () => {
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', WEBHOOK_SECRET)
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fake')
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://settlegrid.ai')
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
    CREATE TABLE consumers (${row}, email text, global_balance_cents int DEFAULT 0, academic_granted_at timestamptz, stripe_customer_id text,
      referral_code text, referred_by_consumer_id uuid);
    CREATE TABLE consumer_tool_balances (${row}, consumer_id uuid, tool_id uuid, balance_cents int DEFAULT 0,
      current_period_spend_cents int DEFAULT 0, spending_limit_cents int, spending_limit_period text,
      period_reset_at timestamptz);
    CREATE TABLE api_keys (${row}, consumer_id uuid, tool_id uuid, key_hash text, status text DEFAULT 'active',
      is_test_key boolean DEFAULT false, ip_allowlist jsonb, last_used_at timestamptz);
    CREATE TABLE invocations (${row}, tool_id uuid, consumer_id uuid, api_key_id uuid, method text, cost_cents int,
      latency_ms int, status text, session_id text, is_test boolean DEFAULT false, referral_code text,
      is_flagged boolean DEFAULT false, metadata jsonb);
    CREATE TABLE processed_webhook_events (event_id text PRIMARY KEY, source text, event_type text NOT NULL,
      processed_at timestamptz NOT NULL DEFAULT now());
  `)
}, 60_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  await pg.close()
})

/** A 200-cent tool, another developer's tool in the same category, and a buyer with 1,000 cents of general credit. */
async function setup() {
  H.store.clear()
  H.called = []
  H.tool = 'ok'
  H.sendEmail.mockClear()
  H.openCheckout.mockClear()
  await pg.exec(`
    TRUNCATE developers, tools, consumers, consumer_tool_balances, api_keys, invocations, processed_webhook_events;
    INSERT INTO developers (id, slug, email, stripe_connect_id) VALUES
      ('${DEV}', 'dev', 'dev@example.com', 'acct_1'), ('${OTHER_DEV}', 'other', 'other@example.com', 'acct_2');
    INSERT INTO tools (id, developer_id, slug, name, category, proxy_endpoint, pricing_config) VALUES
      ('${TOOL}', '${DEV}', 'demo', 'Demo', 'search', 'https://main.example', '{"defaultCostCents":200,"cacheTtlSeconds":0}'),
      ('${OTHER_TOOL}', '${OTHER_DEV}', 'backup', 'Backup', 'search', 'https://backup.example', '{}');
    INSERT INTO consumers (id, email, stripe_customer_id, global_balance_cents, referral_code) VALUES
      ('${BUYER}', 'buyer@harvard.edu', 'cus_1', 1000, NULL),
      ('${INVITER}', 'inviter@example.com', 'cus_2', 0, 'ref_1');
    INSERT INTO api_keys (id, consumer_id, tool_id, key_hash) VALUES ('${KEY_ID}', '${BUYER}', '${TOOL}', 'sg_live_offers_test_key');
  `)
}

const post = (body: object, headers: Record<string, string> = {}) =>
  new NextRequest('https://settlegrid.ai/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'sg_live_offers_test_key', ...headers },
    body: JSON.stringify(body),
  })
let calls = 0
const viaProxy = () => proxy(post({ q: 1 }, { 'idempotency-key': `call-${++calls}` }), { params: Promise.resolve({ slug: 'demo' }) })
const one = async (query: string) => (await pg.query<{ v: number }>(query)).rows[0]?.v
const balance = (dev = DEV) => one(`SELECT balance_cents v FROM developers WHERE id = '${dev}'`)
const credit = (buyer = BUYER) => one(`SELECT global_balance_cents v FROM consumers WHERE id = '${buyer}'`)

beforeEach(async () => {
  await setup()
  H.signedIn = { id: BUYER, email: 'buyer@harvard.edu', verifiedEmail: 'buyer@harvard.edu', emailAutoConfirmSuspected: false }
})

it.each([
  ['answers 500', 500 as const, 500],
  ['answers 503', 503 as const, 503],
  ['times out', 'timeout' as const, 504],
  ['cannot be reached', 'unreachable' as const, 503],
])('when a tool %s, no other tool sees the request and nobody is charged', async (_what, tool, status) => {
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
    const reply = await academic(post({ email: 'buyer@harvard.edu', institutionName: 'Test University' }))
    expect([reply.status, (await reply.json()).code]).toEqual([403, 'OFFER_CLOSED'])
    expect(await credit()).toBe(1000)
    expect(await one('SELECT count(academic_granted_at)::int v FROM consumers')).toBe(0)
    expect(H.sendEmail).not.toHaveBeenCalled()
  })

  it('an invitation adds no credit on either side', async () => {
    const reply = await referral(post({ referralCode: 'ref_1' }))
    expect([reply.status, (await reply.json()).code]).toEqual([403, 'OFFER_CLOSED'])
    expect([await credit(), await credit(INVITER)]).toEqual([1000, 0])
    expect(await one('SELECT count(referred_by_consumer_id)::int v FROM consumers')).toBe(0)
  })
})

describe('credit packs', () => {
  /** What Stripe sends once a checkout is paid, with a real signature. */
  const paid = (event: string, amount: number, metadata: object) => {
    const body = JSON.stringify({
      id: event,
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_1', object: 'checkout.session', amount_total: amount, metadata } },
    })
    const signature = Stripe.webhooks.generateTestHeaderString({ payload: body, secret: WEBHOOK_SECRET })
    return stripeWebhook(new NextRequest('https://settlegrid.ai/', { method: 'POST', body, headers: { 'stripe-signature': signature } }))
  }
  /** Buys the pack through the route, and returns what Stripe was asked to charge and to remember. */
  async function open(packId: string) {
    expect((await buyPack(post({ packId }))).status).toBe(200)
    const checkout = H.openCheckout.mock.calls[0][0] as unknown as Stripe.Checkout.SessionCreateParams
    return { price: checkout.line_items![0].price_data!.unit_amount!, metadata: checkout.metadata! }
  }

  it.each([
    ['pack_20', 2000, 2000],
    ['pack_100', 10000, 9500],
    ['pack_500', 50000, 45000],
    ['pack_1000', 100000, 85000],
  ])('%s costs its face value and is credited once, also at the earlier price', async (packId, faceValue, earlierPrice) => {
    const { price, metadata } = await open(packId)
    expect(price).toBe(faceValue)
    // Stripe can send an event more than once, also at the same time.
    for (let i = 0; i < 2; i++) expect((await paid('evt_1', price, metadata)).status).toBe(200)
    expect(await credit()).toBe(1000 + faceValue)

    // A checkout that was opened before the price changed.
    await Promise.all([paid('evt_2', earlierPrice, metadata), paid('evt_2', earlierPrice, metadata)])
    expect(await credit()).toBe(1000 + 2 * faceValue)

    for (const [i, amount] of [0, earlierPrice - 1, faceValue - 1, faceValue + 1].entries()) {
      expect((await paid(`evt_other_${i}`, amount, metadata)).status).toBe(200)
    }
    await paid('evt_more', price, { ...metadata, creditAmountCents: String(faceValue + 1) })
    expect([await credit(), await credit(INVITER)]).toEqual([1000 + 2 * faceValue, 0])
  })

  it('credits the pack when Stripe tries again after the database failed', async () => {
    const { price, metadata } = await open('pack_100')
    await pg.exec(`
      CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'connection lost'; END $$;
      CREATE TRIGGER refuse BEFORE UPDATE ON consumers FOR EACH ROW EXECUTE FUNCTION refuse();
    `)
    expect((await paid('evt_1', price, metadata)).status).toBe(500)
    await pg.exec('DROP FUNCTION refuse CASCADE')
    expect(await credit()).toBe(1000)
    for (let i = 0; i < 2; i++) await paid('evt_1', price, metadata)
    expect(await credit()).toBe(11000)
  })
})
