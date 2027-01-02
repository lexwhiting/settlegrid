/**
 * Stripe restricts, re-enables or disconnects a developer's account after onboarding.
 * Runs the real Connect webhook, status sync and payout processor on pglite, with a
 * test-only SQL fixture. Stripe, rate limiting, env, email and logging are stand-ins.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'

const H = vi.hoisted(() => ({
  db: null as unknown,
  tx: null as unknown,
  event: null as unknown,
  retrieve: vi.fn(),
  transfer: vi.fn(),
  tip: vi.fn(async (_email: { developerId: string }) => {}),
}))

vi.mock('@/lib/db', () => ({
  get db() {
    return H.db
  },
}))
vi.mock('@/lib/rails', () => ({
  getStripeClient: () => ({ accounts: { retrieve: H.retrieve }, webhooks: { constructEvent: () => H.event } }),
}))
// The payout processor builds its own Stripe client.
vi.mock('stripe', () => ({ default: vi.fn(() => ({ transfers: { create: H.transfer } })) }))
vi.mock('@/lib/email', () => {
  const template = () => ({ subject: 's', html: 'h' })
  return {
    sendEmail: vi.fn(async () => true),
    payoutNotificationEmail: template,
    onboardingNudgeToolEmail: template,
    onboardingNudgePricingEmail: template,
    onboardingNudgeStripeEmail: template,
    onboardingStuckEmail: template,
    onboardingDraftToolEmail: template,
    onboardingStripeIncompleteEmail: template,
  }
})
vi.mock('@/lib/notifications', () => ({ sendNotificationEmail: H.tip }))
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => 'ok' }))
vi.mock('@/lib/redis', () => ({ getRedis: () => ({ get: async () => null, set: async () => 'OK' }) }))
vi.mock('@/lib/rate-limit', () => ({
  apiLimiter: {},
  sdkLimiter: {},
  checkRateLimit: async () => ({ success: true }),
  getClientIp: () => '203.0.113.9',
}))
vi.mock('@/lib/env', () => ({
  getAppUrl: () => 'https://settlegrid.ai',
  getStripeSecretKey: () => 'sk_test_fake',
  getStripeConnectWebhookSecret: () => 'whsec_fake',
}))
vi.mock('@/lib/audit', () => ({ writeAuditLog: vi.fn(async () => {}) }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { POST as webhook } from '@/app/api/billing/webhook/connect/route'
import { GET as onboardingDrip } from '@/app/api/cron/onboarding-drip/route'
import { processPayout } from '@/lib/payouts/process'

const DEV = '00000000-0000-4000-8000-0000000000d1'
const OTHER = '00000000-0000-4000-8000-0000000000d2'
const ACCT = 'acct_dev'
const pg = new PGlite()

beforeAll(async () => {
  const db = drizzle(pg)
  // Keep the open transaction within reach, to change the row in the middle of it.
  const transaction = db.transaction.bind(db)
  db.transaction = (work, config) => transaction((tx) => ((H.tx = tx), work(tx)), config)
  H.db = db
  await pg.exec(`
    CREATE TABLE developers (
      id uuid PRIMARY KEY, email text NOT NULL DEFAULT 'dev@example.com', name text,
      stripe_connect_id text, stripe_connect_status text NOT NULL,
      balance_cents integer NOT NULL, under_review_cents integer NOT NULL DEFAULT 0, payout_minimum_cents integer NOT NULL DEFAULT 100,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE payouts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), developer_id uuid NOT NULL,
      amount_cents integer NOT NULL, platform_fee_cents integer NOT NULL, stripe_transfer_id text,
      period_start timestamptz NOT NULL, period_end timestamptz NOT NULL,
      status text NOT NULL DEFAULT 'pending', error_message text, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE processed_webhook_events (
      event_id text PRIMARY KEY, source text NOT NULL, event_type text NOT NULL,
      processed_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE tools (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), developer_id uuid NOT NULL, name text NOT NULL,
      status text NOT NULL, pricing_config jsonb, created_at timestamptz NOT NULL
    );
  `)
}, 60_000)
afterAll(() => pg.close())

async function setup(status: string) {
  H.retrieve.mockReset()
  H.transfer.mockReset().mockResolvedValue({ id: 'tr_1' })
  await pg.exec('TRUNCATE developers, payouts, tools, processed_webhook_events')
  await pg.query(
    `INSERT INTO developers (id, stripe_connect_id, stripe_connect_status, balance_cents)
     VALUES ($1, '${ACCT}', $2, 5000), ('${OTHER}', 'acct_other', 'active', 99)`,
    [DEV, status],
  )
}
beforeEach(() => setup('active'))

const ON = { charges_enabled: true, payouts_enabled: true }
const NO_PAYOUTS = { charges_enabled: true, payouts_enabled: false }
const NO_CHARGES = { charges_enabled: false, payouts_enabled: true }

let events = 0
/** Deliver one event. `before` is what Stripe says the changed fields were. */
const deliver = (event: { id?: string; type?: string; account?: string; object?: object; before?: object } = {}) => {
  const { id = `evt_${++events}`, type = 'account.updated', account = ACCT, object = {}, before } = event
  H.event = { id, type, account, data: { object, previous_attributes: before } }
  return webhook(
    new NextRequest('https://settlegrid.ai/api/billing/webhook/connect', {
      method: 'POST',
      headers: { 'stripe-signature': 't=1,v1=x' },
      body: '{}',
    }),
  )
}
const status = async (id = DEV) =>
  (await pg.query<{ s: string }>('SELECT stripe_connect_status s FROM developers WHERE id = $1', [id])).rows[0].s
const balance = async () => (await pg.query<{ b: number }>(`SELECT balance_cents b FROM developers WHERE id = '${DEV}'`)).rows[0].b
const gone = (code: string) => H.retrieve.mockRejectedValue(Object.assign(new Error('no access'), { code }))

describe('an account Stripe no longer lets us pay', () => {
  it.each([
    ['payouts are off', 'account.updated', () => H.retrieve.mockResolvedValue(NO_PAYOUTS)],
    ['charges are off', 'account.updated', () => H.retrieve.mockResolvedValue(NO_CHARGES)],
    ['the account was disconnected', 'account.application.deauthorized', () => gone('account_invalid')],
    ['the account was deleted', 'account.updated', () => gone('resource_missing')],
  ])('stops payouts and keeps the balance when %s', async (_why, type, stripeSays) => {
    stripeSays()
    expect((await deliver({ type })).status).toBe(200)
    expect(await status()).toBe('restricted')
    expect(H.retrieve.mock.calls[0][0]).toBe(ACCT)

    const payout = await processPayout({ developerId: DEV, trigger: 'cron' })
    expect(payout).toMatchObject({ ok: false, errorCode: 'STRIPE_NOT_ACTIVE' })
    expect(H.transfer).not.toHaveBeenCalled()
    expect(await balance()).toBe(5000)
    expect(await status(OTHER)).toBe('active')
  })

  it('goes by the account as it is now, not by a late event', async () => {
    H.retrieve.mockResolvedValue(ON)
    await deliver({ object: NO_PAYOUTS, before: { payouts_enabled: true } })
    expect(await status()).toBe('active')

    H.retrieve.mockResolvedValue(NO_PAYOUTS)
    await deliver({ object: ON, before: { payouts_enabled: false } })
    expect(await status()).toBe('restricted')
  })
})

describe('an account Stripe lets us pay', () => {
  it.each(['pending', 'incomplete', 'restricted'])('becomes active when it was stored as %s', async (stored) => {
    await setup(stored)
    H.retrieve.mockResolvedValue(NO_PAYOUTS)
    await deliver()
    expect(await status()).toBe(stored)
    H.retrieve.mockResolvedValue(ON)
    await deliver()
    expect(await status()).toBe('active')
  })
})

describe('a pause after a failed payout', () => {
  const reenabled = { before: { payouts_enabled: false } }
  const bankRefuses = () => deliver({ type: 'payout.failed', object: { id: 'po_1' } })

  it('is kept when an older re-enable event is first delivered after it', async () => {
    H.retrieve.mockResolvedValue(NO_PAYOUTS)
    await deliver()
    expect(await status()).toBe('restricted')
    await bankRefuses()
    expect(await status()).toBe('needs_reconnect')

    H.retrieve.mockResolvedValue(ON)
    expect((await deliver(reenabled)).status).toBe(200)
    expect(await status()).toBe('needs_reconnect')
  })

  it('is kept when it is stored while Stripe is being asked', async () => {
    await setup('restricted')
    H.retrieve.mockImplementation(async () => {
      await (H.tx as ReturnType<typeof drizzle>).execute(
        sql`UPDATE developers SET stripe_connect_status = 'needs_reconnect' WHERE id = ${DEV}`,
      )
      return ON
    })
    expect((await deliver(reenabled)).status).toBe(200)
    expect(await status()).toBe('needs_reconnect')
  })

  it('is kept when Stripe then restricts the account and turns it back on', async () => {
    await bankRefuses()
    for (const now of [NO_PAYOUTS, ON]) {
      H.retrieve.mockResolvedValue(now)
      await deliver(reenabled)
      expect(await status()).toBe('needs_reconnect')
    }
  })
})

describe('onboarding emails', () => {
  it('are not sent to a developer whose account was restricted', async () => {
    await setup('restricted')
    await pg.exec(`
      UPDATE developers SET stripe_connect_status = 'not_started' WHERE id = '${OTHER}';
      INSERT INTO tools (developer_id, name, status, pricing_config, created_at)
        SELECT id, 'A tool', 'active', '{}', now() - interval '2 days' FROM developers;
    `)
    H.tip.mockClear()
    expect((await onboardingDrip(new NextRequest('https://settlegrid.ai/api/cron/onboarding-drip'))).status).toBe(200)
    expect(H.tip.mock.calls.map(([email]) => email.developerId)).toEqual([OTHER])
  })
})

describe('delivery', () => {
  it('ignores an account that no developer uses', async () => {
    expect((await deliver({ account: 'acct_replaced' })).status).toBe(200)
    expect(H.retrieve).not.toHaveBeenCalled()
    expect([await status(), await status(OTHER)]).toEqual(['active', 'active'])
  })

  it('leaves the event for a retry when Stripe gives no answer', async () => {
    H.retrieve.mockRejectedValueOnce(new Error('timeout'))
    expect((await deliver({ id: 'evt_retry' })).status).toBe(500)
    expect(await status()).toBe('active')

    H.retrieve.mockResolvedValue(NO_PAYOUTS)
    expect((await deliver({ id: 'evt_retry' })).status).toBe(200)
    expect(await status()).toBe('restricted')
  })

  it('handles a repeated event once', async () => {
    H.retrieve.mockResolvedValue(NO_PAYOUTS)
    await deliver({ id: 'evt_twice' })
    expect(await status()).toBe('restricted')
    H.retrieve.mockResolvedValue(ON)
    expect(await (await deliver({ id: 'evt_twice' })).json()).toMatchObject({ duplicate: true })
    expect(await status()).toBe('restricted')
  })
})
