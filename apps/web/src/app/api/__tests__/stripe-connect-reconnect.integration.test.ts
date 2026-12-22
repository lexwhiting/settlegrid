/**
 * POST /api/stripe/connect when the developer already has a stored account.
 *
 * Runs the real route, adapter, eligibility router and Drizzle queries against
 * pglite; only Stripe, auth, rate limiting, env, logging and audit are faked.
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
  }),
}))
vi.mock('@/lib/middleware/auth', () => ({
  requireDeveloper: vi.fn(async () => ({ id: DEV, email: 'dev@example.com' })),
}))
vi.mock('@/lib/rate-limit', () => ({
  apiLimiter: {},
  checkRateLimit: vi.fn(async () => ({ success: true })),
  getClientIp: () => '203.0.113.9',
}))
vi.mock('@/lib/env', () => ({ getAppUrl: () => 'https://settlegrid.ai' }))
vi.mock('@/lib/audit', () => ({ writeAuditLog: mocks.audit }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { POST } from '@/app/api/stripe/connect/route'

const DEV = '00000000-0000-0000-0000-0000000000d1'
const OTHER = '00000000-0000-0000-0000-0000000000d2'
const OLD = 'acct_old'
const NEW = 'acct_new'

let pg: PGlite

beforeAll(async () => {
  pg = new PGlite()
  await pg.exec(`CREATE TABLE developers (
    id uuid PRIMARY KEY, tier text NOT NULL, stripe_connect_id text,
    stripe_connect_status text NOT NULL, balance_cents integer NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`)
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
  await pg.exec('TRUNCATE developers')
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
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: NEW,
        details: expect.objectContaining({ replacedAccountId: OLD }),
      }),
    )
  })

  it('keeps the replacement when the onboarding link fails, so a retry does not create another', async () => {
    mocks.retrieve.mockImplementation(async (id: string) => {
      if (id === OLD) throw stripeError('StripePermissionError', 'account_invalid')
      return { id }
    })
    mocks.link.mockRejectedValueOnce(new Error('link failed'))

    expect((await post()).status).toBe(500)
    expect((await row(DEV)).acct).toBe(NEW)

    expect((await post()).status).toBe(200)
    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect((await row(DEV)).acct).toBe(NEW)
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
    expect(mocks.audit.mock.calls[0][0].details).not.toHaveProperty('replacedAccountId')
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
