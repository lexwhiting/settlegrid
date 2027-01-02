/**
 * The second sign-in step, run through the real @supabase/ssr client, the real
 * auth helpers, middleware and route handlers, with PGlite as the database. Only
 * the HTTP layer is replaced: `fetch` answers as Supabase Auth would. Tokens are
 * unsigned. What Supabase itself accepts is shown in second-step.real-auth.ts.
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
import { giveSecondStepCode, needsSecondStep, verifiedTotpIds } from '@/lib/auth/second-step'
import * as mfa from '@/app/api/auth/mfa/route'
import { GET as consumerMe } from '@/app/api/auth/consumer/me/route'
import { GET as consumerSchedules } from '@/app/api/consumer/schedules/route'
import { DELETE as deleteConsumer } from '@/app/api/consumer/account/route'
import { DELETE as deleteDeveloper } from '@/app/api/dashboard/developer/account/route'
import { GET as authCallback } from '@/app/auth/callback/route'

const SUPABASE = 'https://proj.supabase.test'
const COOKIE = 'sb-proj-auth-token'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const EMAIL = 'dev@example.com'
const SET_UP_AT = '2026-02-01T00:00:00.700Z'
const VERIFIED = { id: 'factor-1', factor_type: 'totp', status: 'verified', created_at: SET_UP_AT }
const UNVERIFIED = { id: 'factor-2', factor_type: 'totp', status: 'unverified' }
/** Made with the earlier settings page, which gave every set-up this name. */
const EARLIER = { id: '22222222-2222-4222-8222-222222222222', factor_type: 'totp', friendly_name: 'SettleGrid', status: 'verified', created_at: '2026-01-15T00:00:00Z' }
const QR = 'data:image/svg+xml;utf-8,<svg xmlns="http://www.w3.org/2000/svg"/>'

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
/** With aal2, the session has given a code: now, or at the time in `amr`. */
const token = (aal: string | undefined, sub = USER_ID, amr: unknown = [...(aal === 'aal2' ? [{ method: 'totp', timestamp: Math.floor(Date.now() / 1000) }] : []), { method: 'password', timestamp: 1 }]) =>
  `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, aal, amr, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2ln`

/** What Supabase Auth answers in the current test, by "METHOD /path". */
let auth: Record<string, { status?: number; body: unknown } | (() => { status?: number; body: unknown })>
let calls: string[]
let bearer: string | undefined
/** The last body that each of these got. */
let sent: Record<string, Record<string, unknown>>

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
  sent = {}
  auth = {}
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const path = String(input).replace(`${SUPABASE}/auth/v1`, '')
    const key = `${init?.method ?? 'GET'} ${path.startsWith('/logout') ? path : path.split('?')[0]}`
    bearer = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '')
    calls.push(key)
    if (typeof init?.body === 'string') sent[key] = JSON.parse(init.body)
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
  it.each([['no factors', undefined], ['an empty list', []], ['only an unfinished set-up', [UNVERIFIED]], ['only an unfinished set-up of the earlier page', [{ ...EARLIER, status: 'unverified' }]]])('changes nothing for an account with %s', async (_label, factors) => {
    expect((await requireUser(request('/api/x', signedIn('aal1', factors)))).email).toBe(EMAIL)
    expect(calls).toEqual(['GET /user'])
  })
  it.each([['aal1', [EARLIER]], ['aal2', [EARLIER]], ['aal1', [EARLIER, VERIFIED]], ['aal2', [VERIFIED, EARLIER]]])('refuses every session with a finished set-up of the earlier page: level %s, set-ups %j', async (aal, factors) => {
    await expect(requireUser(request('/api/x', signedIn(aal, factors)))).rejects.toThrow(/two-factor code/)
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
    expect(await needsSecondStep(withToken(token('aal2')), { id: USER_ID, factors: 'unexpected' })).toBe(true)
    for (const created_at of [undefined, 'no date']) expect(await needsSecondStep(withToken(token('aal2')), { id: USER_ID, factors: [{ ...VERIFIED, created_at }] })).toBe(true)
    for (const amr of [undefined, 'totp', [], [null], [{ method: 'totp' }], [{ method: 'password', timestamp: Date.now() }]]) {
      expect(await needsSecondStep(withToken(token('aal2', USER_ID, amr ?? null)), user)).toBe(true)
    }
  })
  it('a code from before the set-up was for another one, which has been removed: it does not count', async () => {
    const at = Math.floor(Date.parse(SET_UP_AT) / 1000)
    const older = { ...VERIFIED, id: 'factor-0', created_at: '2026-01-20T00:00:00Z' }
    const isNeeded = (timestamp: number, factors: unknown) => needsSecondStep(withToken(token('aal2', USER_ID, [{ method: 'totp', timestamp }])), { id: USER_ID, factors })
    expect([await isNeeded(at - 1, [VERIFIED]), await isNeeded(at, [VERIFIED])]).toEqual([true, false])
    expect([await isNeeded(at - 1, [VERIFIED, older]), await isNeeded(at - 1, [VERIFIED, { ...older, status: 'unverified' }])]).toEqual([false, true])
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

describe.each([['developer', '/api/dashboard/developer/account', deleteDeveloper], ['buyer', '/api/consumer/account', deleteConsumer]] as const)('deleting the %s account', (_n, path, remove) => {
  it.each(['aal1', 'aal2'])('is refused with a finished set-up of the earlier page: level %s', async (aal) => {
    const body = { confirm: 'DELETE', password: 'right', mfaCode: '123456' }
    const res = await remove(request(path, signedIn(aal, [EARLIER]), { method: 'DELETE', body }))
    expect([res.status, (await res.json()).code, new Set(calls)]).toEqual([401, 'UNAUTHORIZED', new Set(['GET /user'])])
  })
})

describe('/api/auth/mfa set-up', () => {
  it('returns the picture drawn by Supabase', async () => {
    const cookie = signedIn('aal1')
    auth['POST /factors'] = { body: { id: 'factor-1', type: 'totp', totp: { qr_code: QR.split('utf-8,')[1], secret: 'S', uri: 'otpauth://totp/x' } } }
    const res = await mfa.POST(request('/api/auth/mfa', cookie, { method: 'POST' }))
    expect(await res.json()).toEqual({ factorId: 'factor-1', qrPicture: QR, secret: 'S' })
  })
  const picture = { body: { id: 'factor-1', type: 'totp', totp: { qr_code: '<svg/>', secret: 'S', uri: 'otpauth://totp/x' } } }
  const enroll = (cookie: string) => mfa.POST(request('/api/auth/mfa', cookie, { method: 'POST' }))

  it('starts next to an unfinished one of the earlier page, under another name', async () => {
    auth['POST /factors'] = picture
    expect((await enroll(signedIn('aal1', [{ ...EARLIER, status: 'unverified' }]))).status).toBe(200)
    expect(sent['POST /factors'].friendly_name).not.toBe(EARLIER.friendly_name)
  })
  it.each(['aal1', 'aal2'])('changes nothing at Supabase while there is a finished one of the earlier page: level %s', async (aal) => {
    const cookie = signedIn(aal, [EARLIER, VERIFIED])
    const answers = [await mfa.GET(request('/api/auth/mfa', cookie)), await enroll(cookie)]
    for (const factorId of [EARLIER.id, VERIFIED.id]) {
      answers.push(await mfa.PUT(request('/api/auth/mfa', cookie, { method: 'PUT', body: { factorId, code: '123456' } })))
      answers.push(await mfa.DELETE(request('/api/auth/mfa', cookie, { method: 'DELETE', body: { factorId } })))
    }
    expect(answers.map((r) => r.status)).toEqual(Array(6).fill(401))
    expect(new Set(calls)).toEqual(new Set(['GET /user']))
  })
  describe('removing one of two set-ups', () => {
    const SECOND = { ...VERIFIED, id: '99999999-9999-4999-8999-999999999999', created_at: '2026-03-01T00:00:00Z' }
    const REMOVAL = `DELETE /factors/${SECOND.id}`
    /** An account with two set-ups and two sessions that gave a code. What Supabase does to them is as second-step.real-auth.ts shows. */
    const account = () => {
      const [here, there] = ['here', 'there'].map((name) => `${token('aal2')}${name}`)
      const [alive, factors] = [new Set([here, there]), [VERIFIED, SECOND]]
      const failing = new Set<string>()
      const answer = (key: string, run: () => { status?: number; body: unknown }) => {
        auth[key] = () => (failing.has(key) ? { status: 500, body: { error_code: 'unexpected_failure', msg: 'down' } } : alive.has(bearer ?? '') ? run() : { status: 403, body: { error_code: 'session_not_found', msg: 'gone' } })
      }
      answer('GET /user', () => ({ body: userWith([...factors]) }))
      answer('POST /logout?scope=others', () => { alive.clear(); alive.add(bearer!); return { body: {} } })
      for (const scope of ['global', 'local']) answer(`POST /logout?scope=${scope}`, () => { alive.clear(); return { body: {} } })
      answer(REMOVAL, () => { factors.pop(); return { body: { id: SECOND.id } } })
      const isSignedIn = async (accessToken: string) => {
        const cookie = cookieFor(session(accessToken))
        const answers = await Promise.all([requireDeveloper, requireConsumer].map((check) => check(request('/api/x', cookie)).then(() => true, () => false)))
        expect(answers[0]).toBe(answers[1])
        return answers[0]
      }
      const remove = () => mfa.DELETE(request('/api/auth/mfa', cookieFor(session(here)), { method: 'DELETE', body: { factorId: SECOND.id } }))
      return { here, there, alive, factors, failing, isSignedIn, remove }
    }

    it('ends every session, so a code that was given for it opens nothing', async () => {
      const { here, there, alive, factors, isSignedIn, remove } = account()
      expect([await isSignedIn(here), await isSignedIn(there)]).toEqual([true, true])
      const res = await remove()
      expect([res.status, factors, await isSignedIn(here), await isSignedIn(there)]).toEqual([200, [VERIFIED], false, false])
      expect(res.cookies.getAll().filter((c) => c.name.startsWith(COOKIE)).map((c) => c.value)).toEqual(expect.arrayContaining(['']))
      expect(res.cookies.getAll().some((c) => c.value)).toBe(false)
      // Supabase takes the code out of a session of the removed set-up, so a token that is renewed comes without it.
      const renewed = token('aal1')
      alive.add(renewed)
      expect(await isSignedIn(renewed)).toBe(false)
    })
    it('ends a session that gave a code for it just before it was gone', async () => {
      const { alive, factors, isSignedIn, remove } = account()
      const between = `${token('aal2')}between`
      const removal = auth[REMOVAL] as () => { body: unknown }
      auth[REMOVAL] = () => { alive.add(between); return removal() }
      expect([(await remove()).status, factors, alive.size, await isSignedIn(between)]).toEqual([200, [VERIFIED], 0, false])
    })
    it('removes nothing if the sessions cannot be ended', async () => {
      const { here, there, factors, failing, isSignedIn, remove } = account()
      failing.add('POST /logout?scope=others')
      const res = await remove()
      expect([res.status, res.cookies.getAll(), factors.length, calls.includes(REMOVAL), await isSignedIn(here), await isSignedIn(there)]).toEqual([502, [], 2, false, true, true])
    })
    it('also if Supabase refuses to end them', async () => {
      const { factors, remove } = account()
      auth['POST /logout?scope=others'] = { status: 403, body: { error_code: 'session_not_found', msg: 'gone' } }
      expect([(await remove()).status, factors.length, calls.includes(REMOVAL)]).toEqual([502, 2, false])
    })
    it('leaves no session if it cannot be removed, and does not say that it is', async () => {
      const { here, there, factors, failing, isSignedIn, remove } = account()
      failing.add(REMOVAL)
      const res = await remove()
      expect([res.status, (await res.json()).error, factors.length, await isSignedIn(here), await isSignedIn(there)]).toEqual([502, expect.stringContaining('couldn’t confirm'), 2, false, false])
      expect(res.cookies.getAll().map((c) => c.value).join('')).toBe('')
    })
    it('knows that it is gone if only the answer to that was lost, also for the last one', async () => {
      const { factors, isSignedIn, here, remove } = account()
      factors.shift()
      auth[REMOVAL] = () => { factors.pop(); throw new TypeError('fetch failed') }
      const res = await remove()
      expect([res.status, factors, await isSignedIn(here)]).toEqual([200, [], false])
    })
    it('claims nothing if that cannot be looked up either', async () => {
      const { factors, here, isSignedIn, remove } = account()
      const user = auth['GET /user']
      auth[REMOVAL] = () => { factors.pop(); auth['GET /user'] = { status: 500, body: { msg: 'down' } }; throw new TypeError('fetch failed') }
      const res = await remove()
      expect([res.status, (await res.json()).error]).toEqual([502, expect.stringContaining('couldn’t confirm')])
      auth['GET /user'] = user
      expect(await isSignedIn(here)).toBe(false)
    })
    it('tries again to end every session after it, and says so if that fails', async () => {
      const { factors, failing, remove } = account()
      failing.add('POST /logout?scope=global')
      const res = await remove()
      expect([res.status, (await res.json()).error, factors]).toEqual([502, expect.stringContaining('was removed, but'), [VERIFIED]])
      expect(calls.filter((c) => c === 'POST /logout?scope=global')).toHaveLength(2)
    })
    it('changes nothing if the set-up is not one of this account', async () => {
      const { here, factors, isSignedIn, remove } = account()
      factors.pop()
      expect([(await remove()).status, await isSignedIn(here), new Set(calls)]).toEqual([404, true, new Set(['GET /user'])])
    })
  })
  it('does not switch on a set-up that the earlier page began', async () => {
    const begun = { ...EARLIER, status: 'unverified' }
    const res = await mfa.PUT(request('/api/auth/mfa', signedIn('aal1', [begun]), { method: 'PUT', body: { factorId: begun.id, code: '123456' } }))
    expect([res.status, calls.some((c) => c.includes('/challenge'))]).toEqual([409, false])
  })
  it('offers no code for an account with a finished one of the earlier page', () => {
    for (const factors of [[EARLIER], [EARLIER, VERIFIED]]) expect(verifiedTotpIds(userWith(factors) as never)).toEqual([])
    expect(verifiedTotpIds(userWith([{ ...EARLIER, status: 'unverified' }, VERIFIED]) as never)).toEqual([VERIFIED.id])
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
  it.each(['aal1', 'aal2'])('sends an account with a finished set-up of the earlier page there: level %s', async (aal) => {
    expect(locationOf(await middleware(request('/dashboard', signedIn(aal, [EARLIER, VERIFIED]))))).toBe('/login/verify?redirect=%2Fdashboard')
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
  it.each([[['a', 'b']], [['b', 'a']]])('keeps "too many attempts" when another authenticator says that the code is wrong (%s)', async (order) => {
    auth['POST /factors/a/verify'] = { status: 429, body: { error_code: 'over_request_rate_limit', msg: 'x' } }
    auth['POST /factors/b/verify'] = wrongCode
    expect(await give(order)).toEqual({ ok: false, message: expect.stringContaining('Too many attempts') })
    auth['POST /factors/b/verify'] = { body: session(token('aal2'), [VERIFIED]) }
    expect(await give(order)).toEqual({ ok: true, usedPassword: true })
  })
})
