/**
 * The second sign-in step, run through the real @supabase/ssr client, the real
 * auth helpers, middleware and route handlers, with PGlite as the database. Only
 * the HTTP layer is replaced: `fetch` answers as Supabase Auth would. Tokens are
 * unsigned, so what Supabase itself accepts is not proven here.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { createClient } from '@supabase/supabase-js'
import { NextRequest } from 'next/server'

const holder = vi.hoisted(() => ({ db: null as unknown as Record<string | symbol, unknown> }))
vi.mock('@/lib/db', () => ({
  db: new Proxy({}, {
    get(_t, prop) {
      const value = holder.db[prop]
      return typeof value === 'function' ? value.bind(holder.db) : value
    },
  }),
}))
// Server components call the helpers without a request.
const headerCookies = vi.hoisted(() => ({ value: '' }))
vi.mock('next/headers', () => ({
  cookies: async () => new NextRequest('http://localhost:3005/', { headers: { cookie: headerCookies.value } }).cookies,
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/audit', () => ({ writeAuditLog: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/email', () => ({
  welcomeDeveloperEmail: vi.fn(() => ({ subject: 's', html: 'h' })),
  welcomeConsumerEmail: vi.fn(() => ({ subject: 's', html: 'h' })),
  newSignupNotificationEmail: vi.fn(() => ({ subject: 's', html: 'h' })),
  accountDeletedEmail: vi.fn(() => ({ subject: 's', html: 'h' })),
  sendEmail: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/rate-limit', () => ({
  apiLimiter: {},
  authLimiter: {},
  getClientIp: () => '127.0.0.1',
  checkRateLimit: vi.fn().mockResolvedValue({ success: true, limit: 100, remaining: 99, reset: 0 }),
}))
vi.mock('@/lib/env', async (original) => ({
  ...(await original<typeof import('@/lib/env')>()),
  getGateSecret: () => { throw new Error('not set') },
  getGatePassword: () => { throw new Error('not set') },
}))

import middleware from '@/middleware'
import { requireDeveloper, requireConsumer } from '@/lib/middleware/auth'
import { giveSecondStepCode, needsSecondStep } from '@/lib/auth/second-step'
import * as mfa from '@/app/api/auth/mfa/route'
import { GET as consumerMe } from '@/app/api/auth/consumer/me/route'
import { GET as consumerSchedules } from '@/app/api/consumer/schedules/route'
import { DELETE as deleteConsumer } from '@/app/api/consumer/account/route'
import { GET as authCallback } from '@/app/auth/callback/route'

const SUPABASE = 'https://proj.supabase.test'
const COOKIE = 'sb-proj-auth-token'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const EMAIL = 'dev@example.com'
const VERIFIED = { id: 'factor-1', factor_type: 'totp', status: 'verified' }
const UNVERIFIED = { id: 'factor-2', factor_type: 'totp', status: 'unverified' }
const QR = 'data:image/svg+xml;utf-8,<svg xmlns="http://www.w3.org/2000/svg"/>'

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
const token = (aal: string | undefined, sub = USER_ID, amr = [{ method: 'password' }]) =>
  `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, aal, amr, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2ln`

/** What Supabase Auth answers in the current test, by "METHOD /path". */
let auth: Record<string, { status?: number; body: unknown } | (() => { status?: number; body: unknown })>
let calls: string[]

const userWith = (factors?: unknown) => ({
  id: USER_ID, aud: 'authenticated', email: EMAIL, email_confirmed_at: '2026-01-02T00:00:00Z',
  created_at: '2026-01-01T00:00:00Z', app_metadata: { provider: 'email' }, user_metadata: {},
  identities: [{ provider: 'email', identity_data: { email: EMAIL, email_verified: true } }],
  ...(factors === undefined ? {} : { factors }),
})
const session = (accessToken: string, factors?: unknown, extra = {}) => ({
  access_token: accessToken, token_type: 'bearer', refresh_token: 'refresh-1', expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600, user: userWith(factors), ...extra,
})
const cookieFor = (value: unknown) => `${COOKIE}=base64-${b64(value)}`

function request(path: string, cookie?: string, init: { method?: string; body?: unknown } = {}) {
  return new NextRequest(`http://localhost:3005${path}`, {
    method: init.method ?? 'GET',
    headers: { host: 'localhost:3005', origin: 'http://localhost:3005', ...(cookie ? { cookie } : {}) },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  })
}
const locationOf = (res: Response) => res.headers.get('location')?.replace('http://localhost:3005', '')

let pg: PGlite
beforeAll(async () => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE)
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon')
  pg = new PGlite()
  // Test-only tables with the columns these handlers read or write.
  await pg.exec(`
    CREATE TABLE developers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL,
      name text, slug text, supabase_user_id text UNIQUE);
    CREATE TABLE consumers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL,
      supabase_user_id text UNIQUE, stripe_customer_id text, created_at timestamptz NOT NULL DEFAULT now());
    INSERT INTO developers (email, supabase_user_id) VALUES ('${EMAIL}', '${USER_ID}');
    INSERT INTO consumers (email, supabase_user_id) VALUES ('${EMAIL}', '${USER_ID}');
  `)
  holder.db = drizzle(pg) as never
}, 60_000)
afterAll(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await pg?.close()
})
beforeEach(() => {
  calls = []
  auth = {}
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${String(input).replace(`${SUPABASE}/auth/v1`, '').split('?')[0]}`
    calls.push(key)
    const entry = auth[key]
    if (!entry) throw new TypeError(`fetch failed: ${key}`)
    const { status = 200, body } = typeof entry === 'function' ? entry() : entry
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  })
})
const signedIn = (aal: string | undefined, factors?: unknown) => {
  auth['GET /user'] = { body: userWith(factors) }
  return cookieFor(session(token(aal), factors))
}

describe.each([['requireDeveloper', requireDeveloper], ['requireConsumer', requireConsumer]] as const)('%s', (_n, requireUser) => {
  it('refuses a session without the code when the account has a verified factor', async () => {
    await expect(requireUser(request('/api/x', signedIn('aal1', [VERIFIED])))).rejects.toThrow(/Authentication required.*two-factor code/)
  })
  it('accepts it once the code was given, with one request to Supabase', async () => {
    expect((await requireUser(request('/api/x', signedIn('aal2', [VERIFIED])))).email).toBe(EMAIL)
    expect(calls).toEqual(['GET /user'])
  })
  it('applies the same rule in a server component', async () => {
    headerCookies.value = signedIn('aal1', [VERIFIED])
    await expect(requireUser()).rejects.toThrow(/two-factor code/)
    headerCookies.value = signedIn('aal2', [VERIFIED])
    expect((await requireUser()).email).toBe(EMAIL)
  })
  it('goes by the factors Supabase returns, not by the copy in the cookie', async () => {
    auth['GET /user'] = { body: userWith([VERIFIED]) }
    await expect(requireUser(request('/api/x', cookieFor(session(token('aal1'), []))))).rejects.toThrow(/two-factor code/)
  })
  it.each([['no factors', undefined], ['an empty list', []], ['only an unfinished set-up', [UNVERIFIED]]])('changes nothing for an account with %s', async (_label, factors) => {
    expect((await requireUser(request('/api/x', signedIn('aal1', factors)))).email).toBe(EMAIL)
    expect(calls).toEqual(['GET /user'])
  })
  it('refuses when the level is missing from the token', async () => {
    await expect(requireUser(request('/api/x', signedIn(undefined, [VERIFIED])))).rejects.toThrow(/two-factor code/)
  })
})

describe('needsSecondStep when the level cannot be determined', () => {
  const reader = (getSession: () => Promise<unknown>) => ({ auth: { getSession } }) as never
  const user = { id: USER_ID, factors: [VERIFIED] }
  const withToken = (access_token: string) => reader(async () => ({ data: { session: { access_token } } }))

  it('counts as "code not given"', async () => {
    expect(await needsSecondStep(reader(async () => { throw new Error('offline') }), user)).toBe(true)
    expect(await needsSecondStep(reader(async () => ({ data: { session: null } })), user)).toBe(true)
    expect(await needsSecondStep(withToken('not-a-token'), user)).toBe(true)
    expect(await needsSecondStep(withToken(token('aal2')), { id: USER_ID, factors: 'unexpected' })).toBe(false)
    expect(await needsSecondStep(withToken(token('aal1')), { id: USER_ID, factors: 'unexpected' })).toBe(true)
  })
  it('only takes the level from a token of the same user', async () => {
    expect(await needsSecondStep(withToken(token('aal2')), user)).toBe(false)
    expect(await needsSecondStep(withToken(token('aal2', 'someone-else')), user)).toBe(true)
  })
})

describe('route handlers without the code', () => {
  it('answer 401, also where the error is mapped by its text', async () => {
    const cookie = signedIn('aal1', [VERIFIED])
    for (const handler of [mfa.GET, mfa.POST, mfa.DELETE, consumerMe, consumerSchedules]) {
      expect((await handler(request('/api/x', cookie))).status).toBe(401)
    }
    expect(calls.every((c) => c === 'GET /user')).toBe(true)
  })
  it('consumer account deletion needs a full sign-in, then still asks for its own code', async () => {
    const body = { confirm: 'DELETE' }
    const half = await deleteConsumer(request('/api/consumer/account', signedIn('aal1', [VERIFIED]), { method: 'DELETE', body }))
    expect([half.status, (await half.json()).code]).toEqual([401, 'UNAUTHORIZED'])
    const full = await deleteConsumer(request('/api/consumer/account', signedIn('aal2', [VERIFIED]), { method: 'DELETE', body }))
    expect([full.status, (await full.json()).code]).toEqual([401, 'REAUTH_REQUIRED'])
  })
})

describe('/api/auth/mfa set-up', () => {
  it('returns the picture drawn by Supabase', async () => {
    const cookie = signedIn('aal1')
    auth['POST /factors'] = { body: { id: 'factor-1', type: 'totp', totp: { qr_code: QR.split('utf-8,')[1], secret: 'S', uri: 'otpauth://totp/x' } } }
    const res = await mfa.POST(request('/api/auth/mfa', cookie, { method: 'POST' }))
    expect(await res.json()).toEqual({ factorId: 'factor-1', qrCode: QR, secret: 'S' })
  })
  it('hands the browser the session that Supabase issues for the first code', async () => {
    const cookie = signedIn('aal1', [UNVERIFIED])
    auth['POST /factors/factor-2/challenge'] = { body: { id: 'challenge-1', type: 'totp' } }
    auth['POST /factors/factor-2/verify'] = { body: session(token('aal2'), [{ ...UNVERIFIED, status: 'verified' }]) }
    const res = await mfa.PUT(request('/api/auth/mfa', cookie, { method: 'PUT', body: { factorId: 'factor-2', code: '123456' } }))
    expect(res.status).toBe(200)

    const renewed = res.cookies.getAll().filter((c) => c.value).map((c) => `${c.name}=${c.value}`).join('; ')
    expect(renewed).toContain(`${COOKIE}=`)
    auth['GET /user'] = { body: userWith([VERIFIED]) }
    expect((await requireDeveloper(request('/api/x', renewed))).email).toBe(EMAIL)
  })
})

describe('middleware', () => {
  it.each([
    ['/dashboard/settings', '/login/verify?redirect=%2Fdashboard%2Fsettings'],
    ['/consumer', '/login/verify?redirect=%2Fconsumer'],
    ['/onboarding', '/login/verify?redirect=%2Fonboarding'],
    ['/admin/funnel', '/login/verify?redirect=%2Fadmin%2Ffunnel'],
    // The rest of the address is kept, also when it has a redirect of its own.
    ['/dashboard/settings?tab=security&note=a%26b', '/login/verify?redirect=%2Fdashboard%2Fsettings%3Ftab%3Dsecurity%26note%3Da%2526b'],
    ['/admin/funnel?days=30', '/login/verify?redirect=%2Fadmin%2Ffunnel%3Fdays%3D30'],
    ['/consumer?redirect=//evil.example', '/login/verify?redirect=%2Fconsumer%3Fredirect%3D%2F%2Fevil.example'],
    ['/login?redirect=/academic', '/login/verify?redirect=%2Facademic'],
    ['/login?redirect=//evil.example', '/login/verify?redirect=%2Fdashboard'],
    ['/register', '/login/verify?redirect=%2Fdashboard'],
  ])('sends %s to the code page', async (path, target) => {
    expect(locationOf(await middleware(request(path, signedIn('aal1', [VERIFIED]))))).toBe(target)
  })
  it.each(['/login/verify', '/docs'])('leaves %s open without the code', async (path) => {
    expect(locationOf(await middleware(request(path, signedIn('aal1', [VERIFIED]))))).toBeUndefined()
  })
  it.each([['the code was given', 'aal2', [VERIFIED]], ['there is no factor', 'aal1', undefined]])('changes nothing when %s', async (_label, aal, factors) => {
    const cookie = signedIn(aal, factors)
    expect(locationOf(await middleware(request('/dashboard', cookie)))).toBeUndefined()
    expect(locationOf(await middleware(request('/login', cookie)))).toBe('/dashboard')
  })
  it('keeps a session that was renewed on the way to the code page', async () => {
    auth['GET /user'] = { body: userWith([VERIFIED]) }
    auth['POST /token'] = { body: session(token('aal1'), [VERIFIED], { refresh_token: 'refresh-2' }) }
    const res = await middleware(request('/dashboard', cookieFor(session(token('aal1'), [VERIFIED], { expires_at: 1 }))))
    expect(locationOf(res)).toBe('/login/verify?redirect=%2Fdashboard')
    expect(res.headers.get('set-cookie')).toContain(COOKIE)
  })
})

describe('auth/callback', () => {
  it.each([
    ['with a factor', [VERIFIED], '/login/verify?redirect=%2Fdashboard%2Fsettings'],
    ['without one', undefined, '/dashboard/settings'],
  ])('continues at the right page for an account %s', async (_label, factors, target) => {
    auth['POST /token'] = { body: session(token('aal1'), factors) }
    const cookie = `${COOKIE}-code-verifier=base64-${b64('verifier')}`
    const res = await authCallback(request('/auth/callback?code=abc&next=/dashboard/settings', cookie))
    expect(locationOf(res)).toBe(target)
    expect(res.headers.get('set-cookie')).toContain(`${COOKIE}=`)
  })
})

describe('giveSecondStepCode', () => {
  const wrongCode = { status: 422, body: { error_code: 'mfa_verification_failed', msg: 'Invalid TOTP code entered' } }
  async function give(factorIds: string[]) {
    const supabase = createClient(SUPABASE, 'anon', { auth: { persistSession: false, autoRefreshToken: false } })
    auth['GET /user'] = { body: userWith([VERIFIED]) }
    await supabase.auth.setSession({ access_token: token('aal1'), refresh_token: 'refresh-1' })
    for (const id of factorIds) auth[`POST /factors/${id}/challenge`] = { body: { id: 'challenge-1', type: 'totp' } }
    return giveSecondStepCode(supabase, factorIds, '123456')
  }

  it('tries each authenticator and reports a password sign-in', async () => {
    auth['POST /factors/a/verify'] = wrongCode
    auth['POST /factors/b/verify'] = { body: session(token('aal2'), [VERIFIED]) }
    expect(await give(['a', 'b'])).toEqual({ ok: true, usedPassword: true })
  })
  it('does not report a password for another kind of sign-in', async () => {
    auth['POST /factors/a/verify'] = { body: session(token('aal2', USER_ID, [{ method: 'oauth' }, { method: 'totp' }])) }
    expect(await give(['a'])).toEqual({ ok: true, usedPassword: false })
  })
  it('explains a wrong code and too many attempts', async () => {
    auth['POST /factors/a/verify'] = wrongCode
    expect(await give(['a'])).toEqual({ ok: false, message: expect.stringContaining('wrong or has expired') })
    auth['POST /factors/a/verify'] = { status: 429, body: { error_code: 'over_request_rate_limit', msg: 'x' } }
    expect(await give(['a'])).toEqual({ ok: false, message: expect.stringContaining('Too many attempts') })
  })
})
