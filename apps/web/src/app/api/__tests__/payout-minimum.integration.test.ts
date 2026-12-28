/**
 * The Settings page and the payout-settings API have to accept the same amounts.
 * Runs the real route on pglite with a test-only SQL fixture. Sign-in and rate limiting are stand-ins.
 */
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const DEV = '00000000-0000-4000-8000-0000000000d1'
const OTHER = '00000000-0000-4000-8000-0000000000d2'
const H = vi.hoisted(() => ({ db: null as unknown }))

vi.mock('@/lib/db', () => ({
  get db() {
    return H.db
  },
}))
vi.mock('@/lib/middleware/auth', () => ({ requireDeveloper: async () => ({ id: DEV, email: 'dev@example.com' }) }))
vi.mock('@/lib/rate-limit', () => ({
  apiLimiter: {},
  getClientIp: () => '203.0.113.9',
  checkRateLimit: async () => ({ success: true, limit: 100, remaining: 99, reset: 0 }),
}))

import { PATCH } from '@/app/api/dashboard/developer/payout-settings/route'
import { payoutMinimumToCents } from '@/lib/payout-minimum'

const pg = new PGlite()

beforeAll(async () => {
  H.db = drizzle(pg)
  await pg.exec(`
    CREATE TABLE developers (
      id uuid PRIMARY KEY, payout_schedule text NOT NULL DEFAULT 'monthly',
      payout_minimum_cents integer NOT NULL DEFAULT 2500, updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE audit_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), developer_id uuid, consumer_id uuid,
      action text NOT NULL, resource_type text NOT NULL, resource_id text, details jsonb,
      ip_address text, user_agent text, created_at timestamptz NOT NULL DEFAULT now()
    );
  `)
}, 60_000)
afterAll(() => pg.close())
beforeEach(async () => {
  await pg.exec(`TRUNCATE developers; INSERT INTO developers (id) VALUES ('${DEV}'), ('${OTHER}')`)
})

const rows = async () => (await pg.query('SELECT * FROM developers ORDER BY id')).rows as Record<string, unknown>[]
const save = (payoutMinimumCents: number) =>
  PATCH(
    new NextRequest('http://localhost:3005/api/dashboard/developer/payout-settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payoutMinimumCents }),
    }),
  )

describe('minimum payout setting', () => {
  it.each([['1', 100], ['9.99', 999], ['10', 1000], ['25', 2500], ['500', 50000]])(
    'the page accepts $%s and the API stores it for that developer only',
    async (typed, cents) => {
      const [mine, other] = await rows()
      expect(payoutMinimumToCents(typed)).toBe(cents)
      expect((await save(cents)).status).toBe(200)
      const updated = { ...mine, payout_minimum_cents: cents, updated_at: expect.any(Date) }
      expect(await rows()).toEqual([updated, other])
    },
  )

  it.each([['0.99', 99], ['500.01', 50001]])('the page and the API both refuse $%s and nothing changes', async (typed, cents) => {
    const before = await rows()
    expect(payoutMinimumToCents(typed)).toBeNull()
    expect((await save(cents)).status).toBe(422)
    expect(await rows()).toEqual(before)
  })

  it.each(['', 'abc', '-5', '0'])('the page refuses "%s"', (typed) => {
    expect(payoutMinimumToCents(typed)).toBeNull()
  })
})
