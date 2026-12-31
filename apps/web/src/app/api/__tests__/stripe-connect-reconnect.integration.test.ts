/**
 * POST /api/stripe/connect when the developer already has a stored account.
 *
 * Runs the real route, adapter, eligibility router and Drizzle queries against
 * pglite; only Stripe, auth, rate limiting, env, email, logging and the
 * after-response audit writer are faked. The last group also runs the real
 * callback, Connect webhook and payout processor against the same record.
 * The schema is a test-only CREATE TABLE fixture of the columns involved.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'

const holder = vi.hoisted(() => ({ db: null as unknown }))
const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  retrieve: vi.fn(),
  link: vi.fn(),
  audit: vi.fn(),
  transfer: vi.fn(),
  webhookEvent: vi.fn(),
  sendEmail: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  get db() {
    return holder.db
  },
}))
vi.mock('@/lib/rails', () => ({
  getStripeClient: () => ({
    accounts: { create: mocks.create, retrieve: mocks.retrieve },
    accountLinks: { create: mocks.link },
    webhooks: { constructEvent: mocks.webhookEvent },
  }),
}))
// The payout processor builds its own Stripe client.
vi.mock('stripe', () => ({
  default: vi.fn(() => ({ transfers: { create: mocks.transfer } })),
}))
vi.mock('@/lib/email', () => ({
  sendEmail: mocks.sendEmail,
  stripeConnectCompleteEmail: () => ({ subject: 's', html: 'h' }),
  payoutNotificationEmail: () => ({ subject: 's', html: 'h' }),
}))
vi.mock('@/lib/middleware/auth', () => ({
  requireDeveloper: vi.fn(async () => ({ id: DEV, email: 'dev@example.com' })),
}))
vi.mock('@/lib/rate-limit', () => ({
  apiLimiter: {},
  sdkLimiter: {},
  checkRateLimit: vi.fn(async () => ({ success: true })),
  getClientIp: () => '203.0.113.9',
}))
vi.mock('@/lib/env', () => ({
  getAppUrl: () => 'https://settlegrid.ai',
  getStripeSecretKey: () => 'sk_test_fake',
  getStripeConnectWebhookSecret: () => 'whsec_fake',
}))
vi.mock('@/lib/audit', () => ({ writeAuditLog: mocks.audit }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { POST } from '@/app/api/stripe/connect/route'
import { GET as callback } from '@/app/api/stripe/connect/callback/route'
import { POST as connectWebhook } from '@/app/api/billing/webhook/connect/route'
import { processPayout } from '@/lib/payouts/process'

const DEV = '00000000-0000-0000-0000-0000000000d1'
const OTHER = '00000000-0000-0000-0000-0000000000d2'
const OLD = 'acct_old'
const NEW = 'acct_new'

let pg: PGlite

beforeAll(async () => {
  pg = new PGlite()
  await pg.exec(`
    CREATE TABLE developers (
      id uuid PRIMARY KEY, email text NOT NULL DEFAULT 'dev@example.com', name text,
      tier text NOT NULL, stripe_connect_id text, stripe_connect_status text NOT NULL,
      balance_cents integer NOT NULL, under_review_cents integer NOT NULL DEFAULT 0, payout_minimum_cents integer NOT NULL DEFAULT 100,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE payouts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), developer_id uuid NOT NULL,
      amount_cents integer NOT NULL, platform_fee_cents integer NOT NULL, stripe_transfer_id text,
      period_start timestamptz NOT NULL, period_end timestamptz NOT NULL,
      status text NOT NULL DEFAULT 'pending', error_message text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE audit_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), developer_id uuid, consumer_id uuid,
      action text NOT NULL, resource_type text NOT NULL, resource_id text, details jsonb,
      ip_address text, user_agent text, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE processed_webhook_events (
      event_id text PRIMARY KEY, source text NOT NULL, event_type text NOT NULL,
      processed_at timestamptz NOT NULL DEFAULT now()
    );
  `)
  holder.db = drizzle(pg)
}, 60_000)

afterAll(async () => {
  await pg?.close()
})

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.create.mockReset().mockResolvedValue({ id: NEW })
  mocks.retrieve.mockReset().mockResolvedValue({ id: OLD })
  mocks.link.mockReset().mockResolvedValue({ url: 'https://connect.stripe.com/setup/e/x' })
  mocks.audit.mockReset().mockResolvedValue(undefined)
  mocks.transfer.mockReset()
  mocks.webhookEvent.mockReset()
  mocks.sendEmail.mockReset().mockResolvedValue(true)
  await pg.exec('TRUNCATE developers, payouts, audit_logs, processed_webhook_events')
  await pg.query(
    `INSERT INTO developers (id, tier, stripe_connect_id, stripe_connect_status, balance_cents)
     VALUES ($1, 'free', $3, 'needs_reconnect', 1234), ($2, 'free', 'acct_other', 'active', 99)`,
    [DEV, OTHER, OLD],
  )
})

const post = (countryIso = 'GB') =>
  POST(
    new NextRequest('https://settlegrid.ai/api/stripe/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ countryIso, entityType: 'company', preferredCurrency: 'USD' }),
    }),
  )

async function row(id: string) {
  const { rows } = await pg.query<{ acct: string | null; status: string; balance: number }>(
    `SELECT stripe_connect_id AS acct, stripe_connect_status AS status, balance_cents AS balance
     FROM developers WHERE id = $1`,
    [id],
  )
  return rows[0]
}

/** Details of every account-replacement audit entry stored in the database. */
async function replacements() {
  const { rows } = await pg.query<{ details: unknown }>(
    `SELECT details FROM audit_logs
     WHERE action = 'billing.stripe_connect_account_replaced' AND developer_id = $1
     ORDER BY created_at`,
    [DEV],
  )
  return rows.map((r) => r.details)
}

const stripeError = (type: string, code?: string) =>
  Object.assign(new Error('stripe says no'), { type, code })

describe('POST /api/stripe/connect with a stored account that is gone', () => {
  it.each([
    ['account_invalid', () => mocks.retrieve.mockRejectedValue(stripeError('StripePermissionError', 'account_invalid'))],
    ['resource_missing', () => mocks.retrieve.mockRejectedValue(stripeError('StripeInvalidRequestError', 'resource_missing'))],
    ['a deleted account object', () => mocks.retrieve.mockResolvedValue({ id: OLD, deleted: true })],
  ])('%s: creates a replacement in the chosen country and stores it', async (_name, arrange) => {
    arrange()
    const res = await post('GB')

    expect(res.status).toBe(200)
    expect(mocks.retrieve).toHaveBeenCalledWith(OLD)
    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ country: 'GB', business_type: 'company' }),
    )
    expect(mocks.link).toHaveBeenCalledWith(expect.objectContaining({ account: NEW }))
    // Only the account link and status move; the balance and other developers do not.
    expect(await row(DEV)).toEqual({ acct: NEW, status: 'pending', balance: 1234 })
    expect(await row(OTHER)).toEqual({ acct: 'acct_other', status: 'active', balance: 99 })
    expect(await replacements()).toEqual([{ replacedAccountId: OLD, newAccountId: NEW }])
  })

  it('keeps the replacement when the onboarding link fails, so a retry does not create another', async () => {
    mocks.retrieve.mockImplementation(async (id: string) => {
      if (id === OLD) throw stripeError('StripePermissionError', 'account_invalid')
      return { id }
    })
    mocks.link.mockRejectedValueOnce(new Error('link failed'))

    expect((await post()).status).toBe(500)
    expect((await row(DEV)).acct).toBe(NEW)
    // The swap is on record although no link was issued.
    expect(await replacements()).toEqual([{ replacedAccountId: OLD, newAccountId: NEW }])

    expect((await post()).status).toBe(200)
    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect((await row(DEV)).acct).toBe(NEW)
    expect(await replacements()).toHaveLength(1)
  })
})

describe('POST /api/stripe/connect when the replacement cannot be audited', () => {
  it('stores neither, keeps the old account, and a retry records the full history', async () => {
    mocks.retrieve.mockRejectedValue(stripeError('StripePermissionError', 'account_invalid'))
    mocks.create.mockResolvedValueOnce({ id: 'acct_unaudited' }).mockResolvedValueOnce({ id: NEW })
    await pg.exec('ALTER TABLE audit_logs ADD CONSTRAINT audit_down CHECK (false) NOT VALID')
    try {
      expect((await post()).status).toBe(500)
    } finally {
      await pg.exec('ALTER TABLE audit_logs DROP CONSTRAINT audit_down')
    }
    expect(mocks.link).not.toHaveBeenCalled()
    expect(await row(DEV)).toEqual({ acct: OLD, status: 'needs_reconnect', balance: 1234 })
    expect(await replacements()).toEqual([])

    expect((await post()).status).toBe(200)
    expect(await row(DEV)).toEqual({ acct: NEW, status: 'pending', balance: 1234 })
    expect(await replacements()).toEqual([{ replacedAccountId: OLD, newAccountId: NEW }])
  })
})

describe('late results for the old account never change its replacement', () => {
  /** A promise that settles when the test says so, and a signal that it was reached. */
  function gate() {
    let open = () => {}
    let reach = () => {}
    const opened = new Promise<void>((resolve) => (open = resolve))
    const reached = new Promise<void>((resolve) => (reach = resolve))
    return { open: () => open(), reached, wait: () => (reach(), opened) }
  }
  const pending = { acct: NEW, status: 'pending', balance: 1234 }

  it('onboarding callback: verification of the old account finishes after the swap', async () => {
    const g = gate()
    mocks.retrieve
      .mockImplementationOnce(async () => {
        await g.wait()
        return { id: OLD, charges_enabled: true, payouts_enabled: true, details_submitted: true }
      })
      .mockRejectedValue(stripeError('StripePermissionError', 'account_invalid'))

    const verification = callback(
      new NextRequest(`https://settlegrid.ai/api/stripe/connect/callback?account_id=${OLD}`),
    )
    await g.reached
    expect((await post()).status).toBe(200)
    g.open()
    await verification

    expect(await row(DEV)).toEqual(pending)
    expect(mocks.sendEmail).not.toHaveBeenCalled()
  })

  it('onboarding callback: verifying the replacement itself does activate it', async () => {
    mocks.retrieve.mockRejectedValueOnce(stripeError('StripePermissionError', 'account_invalid'))
    await post()
    mocks.retrieve.mockResolvedValue({ id: NEW, charges_enabled: true, payouts_enabled: true })
    await callback(new NextRequest(`https://settlegrid.ai/api/stripe/connect/callback?account_id=${NEW}`))

    expect(await row(DEV)).toEqual({ ...pending, status: 'active' })
  })

  it.each([
    ['the old account', OLD, 'pending'],
    ['the replacement', NEW, 'needs_reconnect'],
  ])('payout.failed webhook for %s after the swap', async (_name, account, status) => {
    mocks.retrieve.mockRejectedValue(stripeError('StripePermissionError', 'account_invalid'))
    await post()
    mocks.webhookEvent.mockReturnValue({
      id: 'evt_1',
      type: 'payout.failed',
      account,
      data: { object: { id: 'po_1' } },
    })
    const res = await connectWebhook(
      new NextRequest('https://settlegrid.ai/api/billing/webhook/connect', {
        method: 'POST',
        headers: { 'stripe-signature': 'sig' },
        body: '{}',
      }),
    )

    expect(res.status).toBe(200)
    expect(await row(DEV)).toEqual({ ...pending, status })
  })

  it('payout processor: a transfer to the old account fails after the swap', async () => {
    await pg.query(`UPDATE developers SET stripe_connect_status = 'active' WHERE id = $1`, [DEV])
    const g = gate()
    mocks.transfer.mockImplementation(async () => {
      await g.wait()
      throw stripeError('StripePermissionError', 'account_invalid')
    })
    mocks.retrieve.mockRejectedValue(stripeError('StripePermissionError', 'account_invalid'))

    const payout = processPayout({ developerId: DEV, trigger: 'cron' })
    await g.reached
    expect((await post()).status).toBe(200)
    g.open()

    expect(await payout).toMatchObject({ ok: false, errorCode: 'NEEDS_RECONNECT' })
    expect(mocks.transfer.mock.calls[0][0].destination).toBe(OLD)
    // The money comes back; the replacement keeps its own status.
    expect(await row(DEV)).toEqual(pending)
  })

  it('payout processor: without a swap, the failed account is flagged and the balance restored', async () => {
    await pg.query(`UPDATE developers SET stripe_connect_status = 'active' WHERE id = $1`, [DEV])
    mocks.transfer.mockRejectedValue(stripeError('StripePermissionError', 'account_invalid'))

    expect(await processPayout({ developerId: DEV, trigger: 'cron' })).toMatchObject({ ok: false })
    expect(await row(DEV)).toEqual({ acct: OLD, status: 'needs_reconnect', balance: 1234 })
    expect(await row(OTHER)).toEqual({ acct: 'acct_other', status: 'active', balance: 99 })
  })
})

describe('POST /api/stripe/connect with overlapping requests', () => {
  /** Hold every account creation until `n` requests have each made one, with distinct IDs. */
  function overlapCreations(n: number) {
    let calls = 0
    let release = () => {}
    const allCreated = new Promise<void>((resolve) => {
      release = resolve
    })
    mocks.create.mockImplementation(async () => {
      calls += 1
      const id = `acct_new_${calls}`
      if (calls === n) release()
      await allCreated
      return { id }
    })
  }

  it.each([
    ['replacing the same gone account', OLD],
    ['onboarding for the first time', null],
  ])('%s: one account is stored and every link points at it', async (_name, stored) => {
    await pg.query('UPDATE developers SET stripe_connect_id = $2 WHERE id = $1', [DEV, stored])
    mocks.retrieve.mockRejectedValue(stripeError('StripePermissionError', 'account_invalid'))
    overlapCreations(3)

    const responses = await Promise.all([post(), post(), post()])

    expect(responses.map((r) => r.status)).toEqual([200, 200, 200])
    expect(mocks.create).toHaveBeenCalledTimes(3)
    const { acct, status, balance } = await row(DEV)
    expect(acct).toMatch(/^acct_new_[123]$/)
    expect({ status, balance }).toEqual({ status: 'pending', balance: 1234 })
    // No returned link, and no audit entry, names an account that lost the race.
    expect(mocks.link.mock.calls.map(([args]) => args.account)).toEqual([acct, acct, acct])
    expect(mocks.audit.mock.calls.map(([entry]) => entry.resourceId)).toEqual(
      mocks.audit.mock.calls.map(() => acct),
    )
    expect(await replacements()).toEqual(
      stored ? [{ replacedAccountId: OLD, newAccountId: acct }] : [],
    )
  })

  it('a request that finishes creating late does not displace the stored account', async () => {
    mocks.retrieve.mockImplementation(async (id: string) => {
      if (id === OLD) throw stripeError('StripePermissionError', 'account_invalid')
      return { id }
    })
    let finishLate = () => {}
    let lateStarted = () => {}
    const started = new Promise<void>((resolve) => {
      lateStarted = resolve
    })
    mocks.create
      .mockImplementationOnce(async () => {
        lateStarted()
        await new Promise<void>((resolve) => {
          finishLate = resolve
        })
        return { id: 'acct_late' }
      })
      .mockResolvedValueOnce({ id: 'acct_first' })

    const late = post()
    await started
    expect((await post()).status).toBe(200)
    // The first account was stored and has since become active.
    await pg.query(`UPDATE developers SET stripe_connect_status = 'active' WHERE id = $1`, [DEV])
    finishLate()

    expect((await late).status).toBe(200)
    expect(await row(DEV)).toEqual({ acct: 'acct_first', status: 'active', balance: 1234 })
    expect(mocks.link.mock.calls.map(([args]) => args.account)).toEqual(['acct_first', 'acct_first'])
  })

  it('returns 500 without a link if the stored account was cleared meanwhile', async () => {
    mocks.retrieve.mockRejectedValue(stripeError('StripePermissionError', 'account_invalid'))
    mocks.create.mockImplementation(async () => {
      await pg.query('UPDATE developers SET stripe_connect_id = NULL WHERE id = $1', [DEV])
      return { id: NEW }
    })

    expect((await post()).status).toBe(500)
    expect(mocks.link).not.toHaveBeenCalled()
    expect((await row(DEV)).acct).toBeNull()
  })
})

describe('POST /api/stripe/connect keeps the stored account otherwise', () => {
  it.each([
    ['a working account', { id: OLD, details_submitted: true }],
    ['a rejected account', { id: OLD, requirements: { disabled_reason: 'rejected.fraud' } }],
  ])('%s is reused, never replaced', async (_name, account) => {
    mocks.retrieve.mockResolvedValue(account)
    const res = await post()

    expect(res.status).toBe(200)
    expect(mocks.create).not.toHaveBeenCalled()
    expect(mocks.link).toHaveBeenCalledWith(expect.objectContaining({ account: OLD }))
    expect(await row(DEV)).toEqual({ acct: OLD, status: 'needs_reconnect', balance: 1234 })
    expect(await replacements()).toEqual([])
  })

  it.each([
    ['network failure', stripeError('StripeConnectionError')],
    ['Stripe outage', stripeError('StripeAPIError')],
    ['rate limit', stripeError('StripeRateLimitError', 'rate_limit')],
    ['bad API key', stripeError('StripeAuthenticationError', 'api_key_expired')],
    ['other permission error', stripeError('StripePermissionError')],
  ])('%s: returns 500 and changes nothing', async (_name, err) => {
    mocks.retrieve.mockRejectedValue(err)
    const res = await post()

    expect(res.status).toBe(500)
    expect(mocks.create).not.toHaveBeenCalled()
    expect(mocks.link).not.toHaveBeenCalled()
    expect(await row(DEV)).toEqual({ acct: OLD, status: 'needs_reconnect', balance: 1234 })
  })

  it('checks eligibility first: an unsupported country never reaches Stripe', async () => {
    mocks.retrieve.mockRejectedValue(stripeError('StripePermissionError', 'account_invalid'))
    const res = await post('KP')

    expect(res.status).toBe(403)
    expect(mocks.retrieve).not.toHaveBeenCalled()
    expect(mocks.create).not.toHaveBeenCalled()
    expect((await row(DEV)).acct).toBe(OLD)
  })

  it('a developer with no stored account is created without a lookup', async () => {
    await pg.query(`UPDATE developers SET stripe_connect_id = NULL, stripe_connect_status = 'not_started' WHERE id = $1`, [DEV])
    const res = await post()

    expect(res.status).toBe(200)
    expect(mocks.retrieve).not.toHaveBeenCalled()
    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(await row(DEV)).toEqual({ acct: NEW, status: 'pending', balance: 1234 })
  })
})
