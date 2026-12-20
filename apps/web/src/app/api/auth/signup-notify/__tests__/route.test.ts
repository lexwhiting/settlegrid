/**
 * Sign-up webhook route: the shared-secret check runs before any body parsing,
 * DB lookup or email, and fails closed when the secret is not configured.
 * The real email template is used (only sendEmail is mocked) so user-supplied
 * fields are checked as escaped in the HTML that would be sent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

const { mockDb, mockCheckRateLimit, mockSendEmail, mockLogger } = vi.hoisted(() => {
  const mockDb = {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue([{ id: 'dev-1' }]),
  }
  return {
    mockDb,
    mockCheckRateLimit: vi.fn().mockResolvedValue({ success: true, limit: 100, remaining: 99, reset: 0 }),
    mockSendEmail: vi.fn().mockResolvedValue(true),
    mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  }
})

vi.mock('@/lib/db', () => ({ db: mockDb }))
vi.mock('@/lib/db/schema', () => ({
  developers: { id: 'id', email: 'email' },
  consumers: { id: 'id', email: 'email' },
}))
vi.mock('@/lib/rate-limit', () => ({
  apiLimiter: {},
  checkRateLimit: mockCheckRateLimit,
  getClientIp: () => '203.0.113.7',
}))
vi.mock('@/lib/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/email')>()),
  sendEmail: mockSendEmail,
}))
vi.mock('@/lib/logger', () => ({ logger: mockLogger }))

import { POST } from '@/app/api/auth/signup-notify/route'

const SECRET = 'test-signup-webhook-secret'
const PAYLOAD = {
  type: 'INSERT',
  table: 'users',
  record: {
    id: 'u-1',
    email: 'new.user@example.com',
    created_at: '2026-12-18T00:00:00Z',
    raw_user_meta_data: { name: 'New User' },
  },
}

function makeRequest(auth?: string, body: unknown = PAYLOAD) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (auth !== undefined) headers.authorization = auth
  return new NextRequest('http://localhost/api/auth/signup-notify', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockDb.limit.mockResolvedValue([{ id: 'dev-1' }])
  mockSendEmail.mockResolvedValue(true)
  vi.stubEnv('SUPABASE_SIGNUP_WEBHOOK_SECRET', SECRET)
  vi.stubEnv('ADMIN_EMAILS', 'admin@example.com')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('POST /api/auth/signup-notify webhook secret', () => {
  it('rejects a request with no Authorization header (401, no DB lookup, no email)', async () => {
    const res = await POST(makeRequest())
    expect(res.status).toBe(401)
    expect(mockDb.select).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects a wrong secret (401, no DB lookup, no email)', async () => {
    const res = await POST(makeRequest('Bearer not-the-secret'))
    expect(res.status).toBe(401)
    expect(mockDb.select).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('rejects the secret without the Bearer scheme', async () => {
    const res = await POST(makeRequest(SECRET))
    expect(res.status).toBe(401)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  it('checks the secret before parsing the body', async () => {
    const res = await POST(
      new NextRequest('http://localhost/api/auth/signup-notify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not json',
      })
    )
    expect(res.status).toBe(401)
  })

  it('fails closed with 503 when the secret is not configured', async () => {
    vi.stubEnv('SUPABASE_SIGNUP_WEBHOOK_SECRET', '')
    const res = await POST(makeRequest(`Bearer ${SECRET}`))
    expect(res.status).toBe(503)
    expect(mockDb.select).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockLogger.error).toHaveBeenCalledWith('signup_notify.secret_missing', {})
  })

  it('accepts the correct secret and sends exactly one admin email', async () => {
    const res = await POST(makeRequest(`Bearer ${SECRET}`))
    expect(res.status).toBe(200)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })

  it('still returns 429 from the rate limit before the secret check', async () => {
    mockCheckRateLimit.mockResolvedValueOnce({ success: false, limit: 100, remaining: 0, reset: 0 })
    const res = await POST(makeRequest(`Bearer ${SECRET}`))
    expect(res.status).toBe(429)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })
})

describe('POST /api/auth/signup-notify email content', () => {
  it('HTML-escapes the name and email from the payload', async () => {
    const res = await POST(
      makeRequest(`Bearer ${SECRET}`, {
        record: {
          email: 'x<b>@example.com',
          created_at: '2026-12-18T00:00:00Z',
          raw_user_meta_data: { name: '<script>alert(1)</script>' },
        },
      })
    )
    expect(res.status).toBe(200)
    const html = mockSendEmail.mock.calls[0][0].html as string
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toContain('x<b>@example.com')
  })
})
