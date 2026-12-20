/**
 * #151 part B: the ecosystem-metrics cron fails closed when the internal-account
 * list (INTERNAL_ACCOUNT_EMAILS) is not configured, instead of counting the
 * founder, admin and seed accounts as external users. With it configured, those
 * accounts are excluded from the external counts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

const { rows, mockSendEmail, mockLogger } = vi.hoisted(() => ({
  rows: {
    tools: [] as Array<{ ownerEmail: string | null }>,
    developers: [] as Array<{ email: string }>,
    selects: 0,
  },
  mockSendEmail: vi.fn().mockResolvedValue(true),
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('@/lib/db', () => {
  // A minimal query-builder double: the route's three selects, in call order.
  const builder = (result: () => unknown) => {
    const b: Record<string, unknown> = {}
    for (const m of ['from', 'leftJoin', 'where']) b[m] = () => b
    b.then = (ok: (v: unknown) => unknown, err?: (e: unknown) => unknown) => Promise.resolve(result()).then(ok, err)
    return b
  }
  return {
    db: {
      select: (shape: Record<string, unknown>) => {
        rows.selects += 1
        if ('ownerEmail' in shape) return builder(() => rows.tools)
        if ('count' in shape) return builder(() => [{ count: 0 }])
        return builder(() => rows.developers)
      },
    },
  }
})
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => 'ok' }))
vi.mock('@/lib/rate-limit', () => ({
  apiLimiter: {},
  checkRateLimit: vi.fn().mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: 0 }),
  getClientIp: () => '203.0.113.9',
}))
vi.mock('@/lib/email', () => ({ sendEmail: mockSendEmail }))
vi.mock('@/lib/logger', () => ({ logger: mockLogger }))

import { GET } from '@/app/api/cron/ecosystem-metrics/route'

const req = () => new NextRequest('http://localhost/api/cron/ecosystem-metrics', { headers: { authorization: 'Bearer x' } })

beforeEach(() => {
  vi.clearAllMocks()
  rows.selects = 0
  rows.tools = [{ ownerEmail: 'seed-fixture@gmail.com' }, { ownerEmail: 'dev@example.com' }]
  rows.developers = [{ email: 'seed-fixture@gmail.com' }, { email: 'founder-fixture+e2e@gmail.com' }, { email: 'dev@example.com' }]
  vi.stubEnv('ADMIN_EMAILS', 'admin@example.com')
  // External fetches (npm, GitHub) are not under test.
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 500 })))
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('GET /api/cron/ecosystem-metrics internal-account configuration', () => {
  it.each(['', '   '])('fails closed with 500 when INTERNAL_ACCOUNT_EMAILS is %j: no counts, no email', async (value) => {
    vi.stubEnv('INTERNAL_ACCOUNT_EMAILS', value)
    const res = await GET(req())
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(JSON.stringify(body)).toContain('CONFIG_ERROR')
    expect(rows.selects).toBe(0)
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockLogger.error).toHaveBeenCalledWith('cron.ecosystem_metrics.internal_accounts_unconfigured', {})
  })

  it('with the list configured, internal accounts are excluded from the external counts', async () => {
    vi.stubEnv('INTERNAL_ACCOUNT_EMAILS', 'seed-fixture@gmail.com, founder-fixture@gmail.com')
    const res = await GET(req())
    expect(res.status).toBe(200)
    const body = await res.json()
    const metrics = (body.data ?? body).metrics
    expect(metrics.activeToolsTotal).toBe(2)
    expect(metrics.activeToolsExternal).toBe(1)
    expect(metrics.developersTotal).toBe(3)
    expect(metrics.developersExternal).toBe(1)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })
})
