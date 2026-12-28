import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Settings page and the payout-settings API have to accept the same amounts.

const { saved } = vi.hoisted(() => ({ saved: vi.fn() }))

vi.mock('@/lib/db', () => ({
  db: {
    update: () => ({
      set: (values: { payoutMinimumCents: number }) => {
        saved(values.payoutMinimumCents)
        return { where: () => ({ returning: async () => [{ payoutMinimumCents: values.payoutMinimumCents }] }) }
      },
    }),
  },
}))
vi.mock('@/lib/middleware/auth', () => ({ requireDeveloper: async () => ({ id: 'dev-1', email: 'dev@example.com' }) }))
vi.mock('@/lib/audit', () => ({ writeAuditLog: async () => undefined }))
vi.mock('@/lib/rate-limit', () => ({
  apiLimiter: {},
  getClientIp: () => '127.0.0.1',
  checkRateLimit: async () => ({ success: true, limit: 100, remaining: 99, reset: 0 }),
}))

import { PATCH } from '@/app/api/dashboard/developer/payout-settings/route'
import { payoutMinimumToCents } from '@/lib/payout-minimum'

const save = (payoutMinimumCents: number) =>
  PATCH(
    new NextRequest('http://localhost:3005/api/dashboard/developer/payout-settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payoutMinimumCents }),
    }),
  )

describe('minimum payout setting', () => {
  beforeEach(() => saved.mockClear())

  it.each([['1', 100], ['9.99', 999], ['10', 1000], ['25', 2500], ['500', 50000]])(
    'the page accepts $%s and the API saves it',
    async (typed, cents) => {
      expect(payoutMinimumToCents(typed)).toBe(cents)
      expect((await save(cents)).status).toBe(200)
      expect(saved.mock.calls).toEqual([[cents]])
    },
  )

  it.each([['0.99', 99], ['500.01', 50001]])('the page and the API both refuse $%s', async (typed, cents) => {
    expect(payoutMinimumToCents(typed)).toBeNull()
    expect((await save(cents)).status).toBe(422)
    expect(saved).not.toHaveBeenCalled()
  })

  it.each(['', 'abc', '-5', '0'])('the page refuses "%s"', (typed) => {
    expect(payoutMinimumToCents(typed)).toBeNull()
  })
})
