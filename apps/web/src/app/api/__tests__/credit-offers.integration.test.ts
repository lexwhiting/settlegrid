/**
 * Credit offers are closed, credit packs are sold and credited at face value, and a failing
 * tool's request stays with that tool. Real routes, queries and Stripe signature check on a
 * PostgreSQL server of its own, with a test-only SQL fixture. Sign-in, Stripe's checkout API, Redis, email and the
 * tools' servers are stand-ins.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { is } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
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
import { GET as retention } from '@/app/api/cron/data-retention/route'
import * as schema from '@/lib/db/schema'
import { logger } from '@/lib/logger'
import { startPostgres } from '@/test-utils/real-postgres'

const id = (group: number, n: number) => `${group}0000000-0000-4000-8000-00000000000${n}`
const [DEV, OTHER_DEV, TOOL, OTHER_TOOL, BUYER, INVITER, KEY_ID, PURCHASE] = [id(1, 1), id(1, 2), id(2, 1), id(2, 2), id(3, 1), id(3, 2), id(4, 1), id(5, 1)]
const WEBHOOK_SECRET = `whsec_${randomUUID()}`
let server: Awaited<ReturnType<typeof startPostgres>>
const pg = {
  exec: (text: string) => server.client.unsafe(text),
  query: async <T>(text: string) => { const rows = await server.client.unsafe(text); return { rows: [...rows] as T[], affectedRows: rows.count } },
}

beforeAll(async () => {
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', WEBHOOK_SECRET)
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_fake')
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://settlegrid.ai')
  server = await startPostgres()
  H.db = drizzle(server.client)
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
      auto_refill_threshold_cents int DEFAULT 500, alert_at_pct int, UNIQUE (consumer_id, tool_id));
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

afterAll(() => (vi.unstubAllEnvs(), server?.stop()))

/** A 200-cent tool, another developer's tool in the same category, and a buyer with 1,000 cents of general credit. */
async function setup() {
  H.store.clear()
  for (const mock of [H.sendEmail, H.openCheckout]) mock.mockClear()
  Object.assign(H, { called: [], tool: 'ok' })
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
    const body = JSON.stringify({ id: event, type, data: { object: { object: 'checkout.session', mode: 'payment', ...checkout } } })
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
    // Stripe can send an event more than once, and make two events about one checkout.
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

  const COMPLETED = 'checkout.session.completed'
  const PAID = { id: 'cs_1', amount_total: 2000, payment_intent: 'pi_1', payment_status: 'paid' }
  const rows = (like: string) => one(`SELECT count(*)::int v FROM processed_webhook_events WHERE event_id LIKE '${like}'`)

  it.each(kinds)('%s: a checkout that is completed without a payment adds nothing, and a person is told', async (_kind, buy, total) => {
    const metadata = await buy()
    for (const payment_status of ['unpaid', 'no_payment_required', undefined]) {
      expect((await send('evt_1', COMPLETED, { ...PAID, payment_status, metadata })).status).toBe(200)
      expect(logger.error).toHaveBeenLastCalledWith('stripe.webhook.checkout_not_paid', expect.objectContaining({ sessionId: 'cs_1' }))
    }
    expect((await send('evt_2', 'checkout.session.async_payment_succeeded', { ...PAID, metadata })).status).toBe(200)
    expect([await total(), await rows('credited:%'), await one("SELECT count(*)::int v FROM purchases WHERE status = 'completed'")]).toEqual([1000, 0, 0])
  })

  /** Stops every transaction at the given change, until the returned function is called, or the test ends. */
  async function holdAt(change: string) {
    const holder = await server.client.reserve()
    await holder`SELECT pg_advisory_lock(1)`
    await pg.exec(`CREATE OR REPLACE FUNCTION hold() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(1); RETURN COALESCE(NEW, OLD); END $$;
      CREATE TRIGGER hold BEFORE ${change} FOR EACH ROW EXECUTE FUNCTION hold();`)
    let isHeld = true
    const letGo = async () => {
      if (!isHeld) return
      isHeld = false
      await holder`SELECT pg_advisory_unlock(1)`
      holder.release()
      await pg.exec('DROP FUNCTION hold CASCADE')
    }
    onTestFinished(letGo)
    return letGo
  }
  /** Until one connection waits in the database: at the hold, or for another transaction to end. */
  const untilOneWaits = (at: 'hold' | 'transaction') => vi.waitFor(async () =>
    expect(await one(`SELECT count(*)::int v FROM pg_locks WHERE NOT granted AND locktype = '${at === 'hold' ? 'advisory' : 'transactionid'}'`)).toBe(1), { timeout: 5000 })


  const creditChange = (kind: string) => (kind === 'a pack' ? 'UPDATE ON consumers' : 'INSERT ON consumer_tool_balances')
  /** What the version before this one does with an event: it records the event first, and then adds the credit, unless the event is recorded. */
  const record = (event: string) => pg.query(`INSERT INTO processed_webhook_events (event_id, source, event_type) VALUES ('${event}', 'stripe', '${COMPLETED}') ON CONFLICT DO NOTHING RETURNING event_id`)
  const addAsBefore = (kind: string) => pg.exec(kind === 'a pack'
    ? `UPDATE consumers SET global_balance_cents = global_balance_cents + 2000 WHERE id = '${BUYER}'`
    : `INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents) VALUES ('${BUYER}', '${TOOL}', 2000)`)
  const earlierVersion = async (kind: string, event: string) => void ((await record(event)).rows.length > 0 && (await addAsBefore(kind)))

  it.each(kinds.flatMap(([kind, buy, total]) => ['this one', 'the earlier one'].map((first) => [kind, first, buy, total] as const)))('%s: when this version and the one before get the same event at the same time, one adds the credit: %s', async (kind, first, buy, total) => {
    const checkout = { ...PAID, metadata: await buy() }
    if (first === 'this one') {
      const letGo = await holdAt(creditChange(kind))
      const here = send('evt_1', COMPLETED, checkout)
      await untilOneWaits('hold')
      const before = earlierVersion(kind, 'evt_1')
      await untilOneWaits('transaction') // it can't tell yet whether the event is handled
      await letGo()
      expect((await here).status).toBe(200)
      await before
    } else {
      expect((await record('evt_1')).rows).toHaveLength(1)
      expect((await send('evt_1', COMPLETED, checkout)).status).toBe(200)
      await addAsBefore(kind)
    }
    expect([await total(), await rows('evt_1')]).toEqual([3000, 1])
    for (const again of [() => send('evt_1', COMPLETED, checkout), () => earlierVersion(kind, 'evt_1'), () => send('evt_1', COMPLETED, checkout)]) await again()
    expect(await total()).toBe(3000)
  })

  it.each(kinds.flatMap(([kind, buy, total]) => ['this one', 'the one before'].map((next) => [kind, next, buy, total] as const)))('%s: an attempt that fails leaves no record, and the next one adds the credit once, in whichever version: %s', async (kind, next, buy, total) => {
    const checkout = { ...PAID, metadata: await buy() }
    const letGo = await holdAt(creditChange(kind))
    const failed = send('evt_1', COMPLETED, checkout)
    await untilOneWaits('hold')
    await pg.exec(`SELECT pg_cancel_backend(pid) FROM pg_locks WHERE NOT granted AND locktype = 'advisory'`) // while the credit is being added
    expect((await failed).status).toBe(500)
    await letGo()
    expect([await total(), await rows('%')]).toEqual([1000, 0])
    if (next === 'this one') await Promise.all([1, 2, 3].map(() => send('evt_1', COMPLETED, checkout)))
    else await earlierVersion(kind, 'evt_1')
    for (const again of [() => send('evt_1', COMPLETED, checkout), () => earlierVersion(kind, 'evt_1')]) await again()
    expect(await total()).toBe(3000)
  })

  it.each([
    ['a pack: the buyer', 0, `DELETE FROM consumers WHERE id = '${BUYER}'`, `INSERT INTO consumers (id, global_balance_cents) VALUES ('${BUYER}', 1000)`],
    ['credit for one tool: the purchase', 1, 'DELETE FROM purchases', `INSERT INTO purchases (id, consumer_id, tool_id, amount_cents) VALUES ('${PURCHASE}', '${BUYER}', '${TOOL}', 2000)`],
  ])('%s does not exist: nothing is recorded, and the event adds the credit once after a person has restored the row', async (_what, kind, remove, restore) => {
    const [, buy, total] = kinds[kind]
    const checkout = { ...PAID, metadata: await buy() }
    await pg.exec(`UPDATE consumers SET email = 'no-credit@example.com' WHERE id = '${BUYER}'; ${remove}`)
    for (const event of ['evt_1', 'evt_2']) expect((await send(event, COMPLETED, checkout)).status).toBe(500)
    expect([await rows('%'), await one('SELECT count(*)::int v FROM consumer_tool_balances')]).toEqual([0, 0])
    expect(H.sendEmail).not.toHaveBeenCalledWith(expect.objectContaining({ to: 'no-credit@example.com' }))
    await pg.exec(restore)
    for (const event of ['evt_1', 'evt_1', 'evt_2']) expect((await send(event, COMPLETED, checkout)).status).toBe(200)
    expect([await total(), await rows('credited:cs_1')]).toEqual([3000, 1])
  })

  it('credit for one tool: a balance that is removed at the same moment leaves no record of credit, and the next attempt adds it', async () => {
    const [, buy, total] = kinds[1]
    const checkout = { ...PAID, metadata: await buy() }
    await pg.exec(`INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents) VALUES ('${BUYER}', '${TOOL}', 0);
      CREATE OR REPLACE FUNCTION hold() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
      CREATE TRIGGER hold BEFORE UPDATE ON consumer_tool_balances FOR EACH ROW EXECUTE FUNCTION hold();`)
    expect([(await send('evt_1', COMPLETED, checkout)).status, await total(), await rows('%')]).toEqual([500, 1000, 0])
    await pg.exec('DROP TRIGGER hold ON consumer_tool_balances')
    for (const event of ['evt_1', 'evt_2']) expect((await send(event, COMPLETED, checkout)).status).toBe(200)
    expect(await total()).toBe(3000)
  })

  it.each(kinds)('%s: the clean-up job leaves the records, so an event that is sent again adds nothing', async (_kind, buy, total) => {
    const checkout = { ...PAID, metadata: await buy() }
    await send('evt_1', COMPLETED, checkout)
    await pg.exec("UPDATE processed_webhook_events SET processed_at = now() - interval '2 years'")
    expect((await retention(new NextRequest('https://settlegrid.ai/'))).status).toBe(200)
    expect([await rows('credited:cs_1'), await rows('evt_1')]).toEqual([1, 1])
    for (const event of ['evt_1', 'evt_2']) await send(event, COMPLETED, checkout)
    expect(await total()).toBe(3000)
  })
})
