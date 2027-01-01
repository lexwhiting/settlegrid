/**
 * Credit offers are closed, credit packs are sold and credited at face value, and a failing
 * tool's request stays with that tool. Real routes, queries and Stripe signature check on
 * pglite, with a test-only SQL fixture. Sign-in, Stripe's checkout API, Redis, email and the
 * tools' servers are stand-ins.
 */
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { is } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core'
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
  /** The events that Stripe has, those it was asked about, and whether it is down. */
  events: new Map<string, { id: string; type: string; data: { object: { id: string } } }>(),
  askedAbout: [] as string[],
  isStripeDown: false,
  /** What happens before Stripe answers a question about an event. */
  beforeEvents: async () => {},
  /** The checkouts that Stripe says are paid now. */
  paid: new Set<string>(),
  sendEmail: vi.fn(async () => true),
}))

vi.mock('@/lib/db', () => ({ get db() { return H.db } }))
vi.mock('@/lib/redis', () => ({
  getRedis: () => ({
    set: async (key: string, value: string, opts?: { nx?: boolean }) => (opts?.nx && H.store.has(key) ? null : (H.store.set(key, value), 'OK')),
    get: async (key: string) => JSON.parse(H.store.get(key) ?? 'null'),
    del: async (key: string) => void H.store.delete(key),
  }),
  tryRedis: async (fn: () => Promise<unknown>) => fn().catch(() => null),
}))
vi.mock('@/lib/crypto', () => ({ apiKeyHashCandidates: (key: string) => [key] }))
vi.mock('@/lib/fraud', () => ({ isIpBlocked: async () => false, trackFailedAuth: async () => {}, detectFraud: async () => ({ flagged: false, riskScore: 0, signals: [], reasons: [] }) }))
vi.mock('@/lib/rate-limit', () => {
  const ok = async () => ({ success: true })
  return { getClientIp: () => '192.0.2.1', sdkLimiter: {}, apiLimiter: {}, createRateLimiter: () => ({}), checkRateLimit: ok, checkTieredRateLimit: ok }
})
vi.mock('@/lib/email', () => ({ sendEmail: H.sendEmail, creditPurchaseConfirmationEmail: () => ({}), autoRefillConfirmationEmail: () => ({}), paymentFailedEmail: () => ({}) }))
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => 'ok' }))
vi.mock('@/lib/notifications', () => ({ sendNotificationEmail: async () => {} }))
vi.mock('@/lib/middleware/auth', () => ({ requireConsumer: async () => H.signedIn }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('stripe', async (original) => {
  const { default: RealStripe } = await original<{ default: typeof Stripe }>()
  const answer = async <T>(what: () => T) => (H.isStripeDown ? Promise.reject(new Error('Stripe is down')) : what())
  return {
    default: class extends RealStripe {
      constructor(...args: ConstructorParameters<typeof RealStripe>) {
        super(...args)
        Object.assign(this.checkout.sessions, { create: H.openCheckout, retrieve: (id: string) => answer(() => ({ id, payment_status: H.paid.has(id) ? 'paid' : 'unpaid' })) })
        Object.assign(this.events, { retrieve: (id: string) => {
          H.askedAbout.push(id)
          return answer(async () => (await H.beforeEvents(), H.events.get(id)) ?? Promise.reject(Object.assign(new Error(), { code: 'resource_missing' })))
        } })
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
import { GET as retention } from '@/app/api/cron/data-retention/route'
import * as schema from '@/lib/db/schema'

const id = (group: number, n: number) => `${group}0000000-0000-4000-8000-00000000000${n}`
const [DEV, OTHER_DEV, TOOL, OTHER_TOOL, BUYER, INVITER, KEY_ID, PURCHASE] = [id(1, 1), id(1, 2), id(2, 1), id(2, 2), id(3, 1), id(3, 2), id(4, 1), id(5, 1)]
const WEBHOOK_SECRET = `whsec_${randomUUID()}`
const pg = new PGlite()

beforeAll(async () => {
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', WEBHOOK_SECRET)
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fake')
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://settlegrid.ai')
  H.db = drizzle(pg)
  // The tables that only the clean-up job reads, from the schema
  const others = Object.values(schema).filter((t) => is(t, PgTable)).map((t) => getTableConfig(t)).filter(({ name }) => /^(webhook_(endpoints|deliveries)|audit_logs|tool_health_checks|conversion_events|compliance_exports)$/.test(name))
  await pg.exec(others.map(({ name, columns }) => `CREATE TABLE ${name} (${columns.map((c) => `"${c.name}" ${c.getSQLType()}`)});`).join(''))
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
      period_reset_at timestamptz, auto_refill boolean DEFAULT false, auto_refill_amount_cents int DEFAULT 2000,
      auto_refill_threshold_cents int DEFAULT 500, alert_at_pct int);
    CREATE TABLE api_keys (${row}, consumer_id uuid, tool_id uuid, key_hash text, status text DEFAULT 'active',
      is_test_key boolean DEFAULT false, ip_allowlist jsonb, last_used_at timestamptz);
    CREATE TABLE invocations (${row}, tool_id uuid, consumer_id uuid, api_key_id uuid, method text, cost_cents int,
      latency_ms int, status text, session_id text, is_test boolean DEFAULT false, referral_code text,
      is_flagged boolean DEFAULT false, metadata jsonb);
    CREATE TABLE purchases (${row}, consumer_id uuid, tool_id uuid, amount_cents int, stripe_session_id text,
      stripe_payment_intent_id text, status text DEFAULT 'pending', reminder_sent_at timestamptz);
    CREATE TABLE processed_webhook_events (event_id text PRIMARY KEY, source text, event_type text NOT NULL,
      processed_at timestamptz NOT NULL DEFAULT now());
  `)
}, 60_000)

afterAll(() => (vi.unstubAllEnvs(), pg.close()))

/** A 200-cent tool, another developer's tool in the same category, and a buyer with 1,000 cents of general credit. */
async function setup() {
  for (const kept of [H.store, H.events, H.paid]) kept.clear()
  for (const mock of [H.sendEmail, H.openCheckout]) mock.mockClear()
  Object.assign(H, { called: [], askedAbout: [], isStripeDown: false, tool: 'ok' })
  await pg.exec(`
    TRUNCATE developers, tools, consumers, consumer_tool_balances, api_keys, invocations, purchases, processed_webhook_events;
    INSERT INTO developers (id, slug, email, stripe_connect_id) VALUES
      ('${DEV}', 'dev', 'dev@example.com', 'acct_1'), ('${OTHER_DEV}', 'other', 'other@example.com', 'acct_2');
    INSERT INTO tools (id, developer_id, slug, name, category, proxy_endpoint, pricing_config) VALUES
      ('${TOOL}', '${DEV}', 'demo', 'Demo', 'search', 'https://main.example', '{"defaultCostCents":200,"cacheTtlSeconds":0}'),
      ('${OTHER_TOOL}', '${OTHER_DEV}', 'backup', 'Backup', 'search', 'https://backup.example', '{}');
    INSERT INTO consumers (id, email, stripe_customer_id, global_balance_cents, referral_code) VALUES
      ('${BUYER}', 'buyer@harvard.edu', 'cus_1', 1000, NULL),
      ('${INVITER}', 'inviter@example.com', 'cus_2', 0, 'ref_1');
    INSERT INTO processed_webhook_events (event_id, event_type, processed_at) VALUES ('checkout-credit:handover', 'release', now() - interval '6 minutes');
    INSERT INTO api_keys (id, consumer_id, tool_id, key_hash) VALUES ('${KEY_ID}', '${BUYER}', '${TOOL}', 'sg_live_offers_test_key');
  `)
}

const post = (body: object, headers: Record<string, string> = {}) =>
  new NextRequest('https://settlegrid.ai/', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'sg_live_offers_test_key', ...headers }, body: JSON.stringify(body) })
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
  /** What Stripe sends about a checkout, with a real signature. */
  const send = (event: string, type: string, checkout: { id: string; payment_status?: string; [field: string]: unknown }) => {
    if (checkout.payment_status === 'paid') H.paid.add(checkout.id)
    const sent = { id: event, type, data: { object: { object: 'checkout.session', mode: 'payment', created: 1_760_000_000, ...checkout } } }
    H.events.set(event, sent)
    const body = JSON.stringify(sent)
    const signature = Stripe.webhooks.generateTestHeaderString({ payload: body, secret: WEBHOOK_SECRET })
    return stripeWebhook(new NextRequest('https://settlegrid.ai/', { method: 'POST', body, headers: { 'stripe-signature': signature } }))
  }
  const paid = (event: string, id: string, amount: number, metadata: object) =>
    send(event, 'checkout.session.completed', { id, payment_status: 'paid', amount_total: amount, metadata })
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
    // Stripe can send an event more than once, and one checkout in more than one event.
    for (const event of ['evt_1', 'evt_1', 'evt_2']) expect((await paid(event, 'cs_1', price, metadata)).status).toBe(200)
    expect(await credit()).toBe(1000 + faceValue)
    // Another checkout, opened before the price changed. Its events arrive at the same time.
    await Promise.all(['evt_3', 'evt_3', 'evt_4'].map((event) => paid(event, 'cs_2', earlierPrice, metadata)))
    expect(await credit()).toBe(1000 + 2 * faceValue)
    for (const [i, amount] of [0, earlierPrice - 1, faceValue - 1, faceValue + 1].entries()) {
      expect((await paid(`evt_other_${i}`, `cs_other_${i}`, amount, metadata)).status).toBe(200)
    }
    await paid('evt_more', 'cs_more', price, { ...metadata, creditAmountCents: String(faceValue + 1) })
    expect([await credit(), await credit(INVITER)]).toEqual([1000 + 2 * faceValue, 0])
  })

  it('credits the pack when Stripe tries again after the database failed', async () => {
    const { price, metadata } = await open('pack_100')
    await pg.exec(`
      CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'connection lost'; END $$;
      CREATE OR REPLACE TRIGGER refuse BEFORE UPDATE ON consumers FOR EACH ROW EXECUTE FUNCTION refuse();
    `)
    expect((await paid('evt_1', 'cs_1', price, metadata)).status).toBe(500)
    await pg.exec('DROP FUNCTION refuse CASCADE')
    expect(await credit()).toBe(1000)
    for (const event of ['evt_1', 'evt_1', 'evt_2']) await paid(event, 'cs_1', price, metadata)
    expect(await credit()).toBe(11000)
  })

  it('takes only payment methods that are paid at once', async () => {
    await open('pack_20')
    expect(H.openCheckout.mock.calls[0][0]).toMatchObject({ mode: 'payment', payment_method_types: ['card'] })
  })

  /** A pack, and credit for one tool. */
  const kinds = [
    ['a pack', async () => (await open('pack_20')).metadata, credit],
    ['credit for one tool', async () => {
      await pg.exec(`INSERT INTO purchases (id, consumer_id, tool_id, amount_cents) VALUES ('${PURCHASE}', '${BUYER}', '${TOOL}', 2000)`)
      return { purchaseId: PURCHASE, consumerId: BUYER, toolId: TOOL, amountCents: '2000' }
    }, async () => 1000 + ((await one('SELECT sum(balance_cents)::int v FROM consumer_tool_balances')) ?? 0)],
  ] as const

  it.each(kinds)('%s: a complete checkout adds nothing until it is paid, then once', async (_kind, buy, total) => {
    const checkout = { id: 'cs_1', amount_total: 2000, metadata: await buy() }
    for (const [i, payment_status] of ['unpaid', 'no_payment_required', undefined].entries()) {
      expect((await send(`evt_open_${i}`, 'checkout.session.completed', { ...checkout, payment_status })).status).toBe(200)
    }
    expect([await total(), await one("SELECT count(*)::int v FROM purchases WHERE status = 'completed'")]).toEqual([1000, 0])
    const settled = { ...checkout, payment_status: 'paid' }
    await Promise.all(['evt_paid', 'evt_paid_again'].map((event) => send(event, 'checkout.session.async_payment_succeeded', settled)))
    await send('evt_late', 'checkout.session.completed', settled)
    expect(await total()).toBe(3000)
  })

  const [COMPLETED, PAID_LATER] = ['checkout.session.completed', 'checkout.session.async_payment_succeeded']
  /** The row that an earlier version leaves for an event, so long ago. */
  const recordedEarlier = (event: string, type: string, ago: string) =>
    pg.exec(`INSERT INTO processed_webhook_events (event_id, source, event_type, processed_at) VALUES ('${event}', 'stripe', '${type}', now() - interval '${ago}')`)
  const addEarlierCredit = (kind: string) => pg.exec(kind === 'a pack'
    ? `UPDATE consumers SET global_balance_cents = global_balance_cents + 2000 WHERE id = '${BUYER}'`
    : `INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents) VALUES ('${BUYER}', '${TOOL}', 2000);
       UPDATE purchases SET status = 'completed', stripe_payment_intent_id = 'pi_1'`)
  /** What Stripe can still send about a checkout that an earlier version credited. */
  const LATER_EVENTS: [string, [string, string, string][]][] = [
    ['the payment, and the first event again', [['evt_paid', PAID_LATER, 'paid'], ['evt_paid', PAID_LATER, 'paid'], ['evt_paid_again', PAID_LATER, 'paid'], ['evt_before', COMPLETED, 'unpaid']]],
    ['another event that says it is complete and paid', [['evt_other', COMPLETED, 'paid'], ['evt_other', COMPLETED, 'paid'], ['evt_third', COMPLETED, 'paid']]],
    ['the payment, then another event that says it is complete', [['evt_paid', PAID_LATER, 'paid'], ['evt_other', COMPLETED, 'unpaid']]],
    ['those two the other way round', [['evt_other', COMPLETED, 'unpaid'], ['evt_paid', PAID_LATER, 'paid']]],
  ]
  it.each(kinds.flatMap(([kind, buy, total]) => LATER_EVENTS.map(([name, events]) => [kind, name, buy, total, events] as const)))('%s: credit that an earlier version added is not added again: %s', async (kind, _name, buy, total, events) => {
    const checkout = { id: 'cs_1', amount_total: 2000, payment_intent: 'pi_1', metadata: await buy() }
    // What the earlier version left: the credit, and the event's own row. A purchase also got its payment.
    H.events.set('evt_before', { id: 'evt_before', type: COMPLETED, data: { object: checkout } })
    await recordedEarlier('evt_before', COMPLETED, '1 hour')
    await addEarlierCredit(kind)
    expect(await total()).toBe(3000)
    for (const [event, type, payment_status] of events) expect((await send(event, type, { ...checkout, payment_status })).status).toBe(200)
    expect(await total()).toBe(3000)
    // Another checkout is credited, also for the same purchase: a reminder can open a second one.
    await send('evt_new', COMPLETED, { ...checkout, id: 'cs_2', payment_intent: 'pi_2', payment_status: 'paid' })
    expect(await total()).toBe(5000)
  })

  it('credit for one tool: the first checkout is not credited again after a second one for the same purchase', async () => {
    const [, buy, total] = kinds[1]
    const checkout = { amount_total: 2000, metadata: await buy() }
    // The earlier version credited the first checkout. The second one then replaced its payment.
    H.events.set('evt_before', { id: 'evt_before', type: COMPLETED, data: { object: { id: 'cs_1' } } })
    await recordedEarlier('evt_before', COMPLETED, '1 hour')
    await addEarlierCredit('credit for one tool')
    await send('evt_second', COMPLETED, { ...checkout, id: 'cs_2', payment_intent: 'pi_2', payment_status: 'paid' })
    expect([await total(), await one("SELECT (stripe_payment_intent_id = 'pi_2')::int v FROM purchases")]).toEqual([5000, 1])
    const first = { ...checkout, id: 'cs_1', payment_intent: 'pi_1', payment_status: 'paid' }
    for (const [event, type] of [['evt_x', COMPLETED], ['evt_y', PAID_LATER], ['evt_z', COMPLETED]]) expect((await send(event, type, first)).status).toBe(200)
    await send('evt_second_again', COMPLETED, { ...checkout, id: 'cs_2', payment_intent: 'pi_2', payment_status: 'paid' })
    expect(await total()).toBe(5000)
  })

  it.each(kinds)('%s: a payment that an earlier version passed over is credited at the late completed checkout, once', async (_kind, buy, total) => {
    const checkout = { id: 'cs_1', amount_total: 2000, payment_intent: 'pi_1', metadata: await buy() }
    // The earlier version recorded the event about the payment and did nothing else.
    await recordedEarlier('evt_paid', PAID_LATER, '1 hour')
    H.paid.add('cs_1')
    const open = (event: string) => send(event, COMPLETED, { ...checkout, payment_status: 'unpaid' })
    H.isStripeDown = true
    expect([(await open('evt_open')).status, await total()]).toEqual([500, 1000])
    H.isStripeDown = false
    await Promise.all([open('evt_open'), open('evt_open'), open('evt_open_again')])
    await send('evt_paid', PAID_LATER, { ...checkout, payment_status: 'paid' })
    await send('evt_paid_again', PAID_LATER, { ...checkout, payment_status: 'paid' })
    expect(await total()).toBe(3000)
  })

  it('credit for one tool: an earlier version that stopped halfway left no payment, so the credit is added', async () => {
    const [, buy, total] = kinds[1]
    const checkout = { id: 'cs_1', amount_total: 2000, payment_intent: 'pi_1', payment_status: 'paid', metadata: await buy() }
    H.events.set('evt_before', { id: 'evt_before', type: COMPLETED, data: { object: checkout } })
    await recordedEarlier('evt_before', COMPLETED, '1 hour')
    for (const event of ['evt_1', 'evt_1', 'evt_2']) expect((await send(event, COMPLETED, checkout)).status).toBe(200)
    expect(await total()).toBe(3000)
  })

  it.each(kinds)('%s: waits while Stripe cannot say whether an earlier version credited it', async (_kind, buy, total) => {
    const checkout = { id: 'cs_1', amount_total: 2000, payment_intent: 'pi_1', payment_status: 'paid', metadata: await buy() }
    H.events.set('evt_other', { id: 'evt_other', type: COMPLETED, data: { object: { id: 'cs_other' } } })
    await recordedEarlier('evt_other', COMPLETED, '1 hour')
    H.isStripeDown = true
    expect((await send('evt_1', COMPLETED, checkout)).status).toBe(500)
    expect(await total()).toBe(1000)
    H.isStripeDown = false
    for (const event of ['evt_1', 'evt_1', 'evt_2']) expect((await send(event, COMPLETED, checkout)).status).toBe(200)
    expect(await total()).toBe(3000)
  })

  it.each(kinds)('%s: is credited once if the request stopped after it recorded the event', async (_kind, buy, total) => {
    const checkout = { id: 'cs_1', amount_total: 2000, payment_intent: 'pi_1', payment_status: 'paid', metadata: await buy() }
    await pg.exec(`INSERT INTO processed_webhook_events (event_id, source, event_type) VALUES ('evt_1', 'stripe-checkout', '${COMPLETED}')`)
    await Promise.all([1, 2, 3].map(() => send('evt_1', COMPLETED, checkout)))
    expect(await total()).toBe(3000)
  })

  const rows = (like: string) => one(`SELECT count(*)::int v FROM processed_webhook_events WHERE event_id LIKE '${like}'`)
  it.each([['Stripe has its event', 'cs_1', 1], ['Stripe no longer has the event', undefined, 1], ['there are too many events to ask about', 'cs_other', 101]])('a pack that an earlier version may have credited waits for a person: %s', async (_case, about, count) => {
    const checkout = { id: 'cs_1', amount_total: 2000, payment_status: 'paid', metadata: (await open('pack_20')).metadata }
    for (let i = 0; i < count; i++) {
      await recordedEarlier(`evt_old_${i}`, COMPLETED, '1 hour')
      if (about) H.events.set(`evt_old_${i}`, { id: `evt_old_${i}`, type: COMPLETED, data: { object: { id: about } } })
    }
    for (const event of ['evt_1', 'evt_1', 'evt_2']) expect((await send(event, COMPLETED, checkout)).status).toBe(200)
    expect([await credit(), await rows('review:cs_1'), await rows('credited:%')]).toEqual([1000, 1, 0])
    // A checkout that was opened after those events has its credit at once, and Stripe is not asked.
    H.askedAbout = []
    await send('evt_new', COMPLETED, { ...checkout, id: 'cs_2', created: Math.floor(Date.now() / 1000) })
    expect([await credit(), H.askedAbout]).toEqual([3000, []])
    await pg.exec("DELETE FROM processed_webhook_events WHERE event_id LIKE 'evt_old%'")
    for (const event of ['evt_1', 'evt_2']) await send(event, COMPLETED, checkout)
    expect(await credit()).toBe(5000)
  })

  /** What an earlier version does once it has received a `completed` event: it records it, and adds the credit unless somebody had recorded it. */
  const earlierVersion = async (kind: string, event: string) => {
    const { affectedRows } = await pg.query(`INSERT INTO processed_webhook_events (event_id, source, event_type) VALUES ('${event}', 'stripe', '${COMPLETED}') ON CONFLICT DO NOTHING`)
    if (affectedRows) await addEarlierCredit(kind)
  }

  it.each(kinds.flatMap(([kind, buy, total]) => ['the same event', 'another event', 'an event that it fails to handle'].map((which) => [kind, which, buy, total] as const)))('%s: right after the release, an earlier version that has received %s about the checkout, and not recorded it yet, and this one add one credit', async (kind, which, buy, total) => {
    const checkout = { id: 'cs_1', amount_total: 2000, payment_intent: 'pi_1', payment_status: 'paid', metadata: await buy() }
    const answers = async () => { const all = []; for (const [event, type] of [['evt_1', COMPLETED], ['evt_paid', PAID_LATER], ['evt_1', COMPLETED]]) all.push((await send(event, type, checkout)).status); return all }
    H.events.set('evt_2', { id: 'evt_2', type: COMPLETED, data: { object: checkout } })
    await pg.exec('DELETE FROM processed_webhook_events')
    // An event of any kind starts the pause, and is handled at once.
    expect([(await send('evt_first', 'customer.created', { id: 'cus_1' })).status, await answers(), await total()]).toEqual([200, [503, 503, 503], 1000])
    expect(await rows('evt_%')).toBe(1)
    await pg.exec("UPDATE processed_webhook_events SET processed_at = now() - interval '4 minutes'")
    if (!which.includes('fails')) await earlierVersion(kind, which === 'the same event' ? 'evt_1' : 'evt_2')
    expect(await answers()).toEqual([503, 503, 503])
    await pg.exec("UPDATE processed_webhook_events SET processed_at = now() - interval '6 minutes'")
    expect([await answers(), await total(), await answers(), await total()]).toEqual([[200, 200, 200], 3000, [200, 200, 200], 3000])
  })

  it.each(kinds)('%s: an attempt that fails after another one has added the credit leaves the record of the event', async (kind, buy, total) => {
    const checkout = { id: 'cs_1', amount_total: 2000, payment_intent: 'pi_1', payment_status: 'paid', metadata: await buy() }
    await recordedEarlier('evt_old', COMPLETED, '1 hour')
    H.events.set('evt_old', { id: 'evt_old', type: COMPLETED, data: { object: { id: 'cs_other' } } })
    H.beforeEvents = async () => {
      H.beforeEvents = async () => {}
      expect((await send('evt_1', COMPLETED, checkout)).status).toBe(200)
      throw new Error('Stripe is down')
    }
    expect([(await send('evt_1', COMPLETED, checkout)).status, await total(), await rows('evt_1')]).toEqual([500, 3000, 1])
    await earlierVersion(kind, 'evt_1')
    expect([(await send('evt_1', COMPLETED, checkout)).status, await total()]).toEqual([200, 3000])
  })

  it.each(kinds)('%s: an attempt that fails while another one adds the credit leaves the record of the event', async (kind, buy, total) => {
    const checkout = { id: 'cs_1', amount_total: 2000, payment_intent: 'pi_1', payment_status: 'paid', metadata: await buy() }
    await recordedEarlier('evt_old', COMPLETED, '1 hour')
    H.events.set('evt_old', { id: 'evt_old', type: COMPLETED, data: { object: { id: 'cs_other' } } })
    H.beforeEvents = async () => { H.beforeEvents = async () => {}; throw new Error('Stripe is down') }
    // The other attempt comes right before the record would be deleted on its own. In a transaction of ours, it has to wait for that.
    const db = H.db as ReturnType<typeof drizzle>
    const remove = db.delete.bind(db)
    const other = vi.fn(() => send('evt_1', COMPLETED, checkout))
    const alone = vi.spyOn(db, 'delete').mockImplementation((table) => ({ where: async (which: never) => { await other(); await remove(table).where(which) } }) as never)
    const failed = await send('evt_1', COMPLETED, checkout)
    alone.mockRestore()
    if (other.mock.calls.length === 0) await other()
    expect([failed.status, await total(), await rows('evt_1')]).toEqual([500, 3000, 1])
    await earlierVersion(kind, 'evt_1')
    expect(await total()).toBe(3000)
  })

  it.each(kinds.flatMap(([kind, buy, total]) => ['checkout.session.expired', 'customer.created'].map((type) => [kind, type, buy, total] as const)))('%s: if an earlier version came back and handled an event (%s), the release after it waits again', async (kind, type, buy, total) => {
    const checkout = { id: 'cs_1', amount_total: 2000, payment_intent: 'pi_1', payment_status: 'paid', metadata: await buy() }
    const answers = async () => [(await send('evt_paid', PAID_LATER, checkout)).status, (await send('evt_1', COMPLETED, checkout)).status]
    await recordedEarlier('evt_earlier', type, '1 minute') // the first release was 6 minutes ago
    expect([await answers(), await total()]).toEqual([[503, 503], 1000])
    H.events.set('evt_2', { id: 'evt_2', type: COMPLETED, data: { object: checkout } })
    await earlierVersion(kind, 'evt_2') // still at work
    await pg.exec("UPDATE processed_webhook_events SET processed_at = processed_at - interval '6 minutes'")
    expect(await answers()).toEqual([503, 503]) // since it handled another one
    await pg.exec("UPDATE processed_webhook_events SET processed_at = processed_at - interval '6 minutes'")
    expect([await answers(), await total()]).toEqual([[200, 200], 3000])
  })

  it.each(kinds)('%s: no clean-up removes what keeps a checkout from being credited again', async (_kind, buy, total) => {
    const checkout = { id: 'cs_1', amount_total: 2000, payment_intent: 'pi_1', payment_status: 'paid', metadata: await buy() }
    await send('evt_1', COMPLETED, checkout)
    await recordedEarlier('evt_old', COMPLETED, '2 years')
    await pg.exec("UPDATE processed_webhook_events SET processed_at = now() - interval '2 years'")
    expect((await retention(new NextRequest('https://settlegrid.ai/'))).status).toBe(200)
    expect([await rows('credited:cs_1'), await rows('evt_1'), await rows('evt_old')]).toEqual([1, 1, 1])
    for (const event of ['evt_1', 'evt_2']) await send(event, COMPLETED, checkout)
    expect(await total()).toBe(3000)
  })
})

it('only the two Stripe webhooks delete records of events, each after a failure of its own', () => {
  const removes = /\.delete\(\s*(\w+\.)?processedWebhookEvents\b|(DELETE\s+FROM|TRUNCATE)[^;`]*processed_webhook_events/i
  const files = ['src', 'drizzle', 'scripts'].flatMap((dir) => readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((name) => `${dir}/${name}`))
  const found = files.filter((file) => /\.(ts|tsx|mts|js|mjs|sql)$/.test(file) && !/__tests__|\.test\./.test(file) && statSync(file).isFile() && removes.test(readFileSync(file, 'utf8')))
  expect(found.sort()).toEqual(['src/app/api/billing/webhook/connect/route.ts', 'src/app/api/billing/webhook/route.ts'])
})
