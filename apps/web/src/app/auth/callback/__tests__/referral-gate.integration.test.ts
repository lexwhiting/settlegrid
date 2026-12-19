/**
 * #153 evidence: the sg_ref referral is applied by /auth/callback ONLY after a
 * successful Supabase code exchange, and only for a newly created developer.
 * Runs the real GET handler against real Postgres (pglite, schema pushed from
 * lib/db/schema), so the referral's database effects (signup_invites row, both
 * bonus balances, referred_by) are observed, not mocked. Only the Supabase
 * client (no network), email, logger and audit writer are faked.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { eq } from 'drizzle-orm'
import { NextRequest } from 'next/server'

// drizzle-kit/api's ESM build is broken under vitest; load the CJS build
// (in-process, in-memory only; same harness as the other pglite tests).
const { pushSchema } = createRequire(import.meta.url)('drizzle-kit/api') as typeof import('drizzle-kit/api')

const holder = vi.hoisted(() => ({ db: null as unknown as ReturnType<typeof drizzle> }))
const exchange = vi.hoisted(() => ({
  result: null as null | { data: { user: unknown }; error: unknown },
  calls: 0,
}))

vi.mock('@/lib/db', () => ({
  db: new Proxy(
    {},
    {
      get(_t, prop, recv) {
        const real = holder.db as unknown as Record<string | symbol, unknown>
        if (!real) throw new Error('pglite db not initialized (beforeAll did not run)')
        const value = Reflect.get(real, prop, recv)
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(real) : value
      },
    },
  ),
}))
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({
    auth: {
      exchangeCodeForSession: async () => {
        exchange.calls += 1
        return exchange.result
      },
    },
  }),
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/email', () => ({
  welcomeDeveloperEmail: vi.fn(() => ({ subject: 's', html: 'h' })),
  welcomeConsumerEmail: vi.fn(() => ({ subject: 's', html: 'h' })),
  newSignupNotificationEmail: vi.fn(() => ({ subject: 's', html: 'h' })),
  sendEmail: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/audit', () => ({ writeAuditLog: vi.fn().mockResolvedValue(undefined) }))

import { GET } from '@/app/auth/callback/route'
import * as schema from '@/lib/db/schema'

let pg: PGlite
let db: ReturnType<typeof drizzle>

const REFERRER = '00000000-0000-0000-0000-0000000000a1'
const REF_CODE = 'inv_0123456789abcdef01234567'
const NEW_EMAIL = 'new.dev@example.com'
const NEW_AUTH_ID = 'auth-user-new-1'

beforeAll(async () => {
  pg = new PGlite()
  await pg.waitReady
  db = drizzle(pg, { schema })
  const res = await pushSchema(schema as Record<string, unknown>, db as never)
  await res.apply()
  holder.db = db
}, 60_000)

afterAll(async () => {
  await pg?.close()
})

beforeEach(async () => {
  vi.clearAllMocks()
  exchange.result = null
  exchange.calls = 0
  await pg.exec('TRUNCATE "signup_invites", "consumers", "developers" RESTART IDENTITY CASCADE')
  await db.insert(schema.developers).values({
    id: REFERRER,
    email: 'referrer@example.com',
    inviteCode: REF_CODE,
    updatedAt: new Date(),
  })
})

function callback(query: string, ref: string | null = REF_CODE): NextRequest {
  const headers: Record<string, string> = {}
  if (ref) headers.cookie = `sg_ref=${ref}`
  return new NextRequest(`http://localhost/auth/callback${query}`, { headers })
}

async function settle(): Promise<void> {
  // processSignupInvite is fire-and-forget; let its queries and transaction finish.
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 10))
}

async function referralState() {
  const invites = await db.select().from(schema.signupInvites)
  const [referrer] = await db
    .select({ bonus: schema.developers.bonusOpsBalance })
    .from(schema.developers)
    .where(eq(schema.developers.id, REFERRER))
  const [invitee] = await db
    .select({ id: schema.developers.id, bonus: schema.developers.bonusOpsBalance, referredBy: schema.developers.referredByDeveloperId })
    .from(schema.developers)
    .where(eq(schema.developers.email, NEW_EMAIL))
  return { invites, referrerBonus: referrer?.bonus, invitee }
}

describe('/auth/callback applies sg_ref only after a successful code exchange', () => {
  it('missing code: redirects to login, no exchange, referral not applied', async () => {
    const res = await GET(callback(''))
    await settle()
    expect(res.headers.get('location')).toBe('http://localhost/login?error=missing_code')
    expect(exchange.calls).toBe(0)
    const s = await referralState()
    expect(s.invites).toHaveLength(0)
    expect(s.referrerBonus).toBe(0)
    expect(s.invitee).toBeUndefined()
  })

  it('exchange returns an error: redirects to login, referral not applied, no developer created', async () => {
    exchange.result = { data: { user: null }, error: { message: 'invalid grant' } }
    const res = await GET(callback('?code=bad-code'))
    await settle()
    expect(exchange.calls).toBe(1)
    expect(res.headers.get('location')).toBe('http://localhost/login?error=auth_failed')
    const s = await referralState()
    expect(s.invites).toHaveLength(0)
    expect(s.referrerBonus).toBe(0)
    expect(s.invitee).toBeUndefined()
  })

  it('exchange returns no user (and no error): redirects to login, referral not applied', async () => {
    exchange.result = { data: { user: null }, error: null }
    const res = await GET(callback('?code=no-user'))
    await settle()
    expect(res.headers.get('location')).toBe('http://localhost/login?error=auth_failed')
    const s = await referralState()
    expect(s.invites).toHaveLength(0)
    expect(s.referrerBonus).toBe(0)
    expect(s.invitee).toBeUndefined()
  })

  it('successful exchange for a new developer: referral applied once, both credited, cookie cleared', async () => {
    exchange.result = {
      data: { user: { id: NEW_AUTH_ID, email: NEW_EMAIL, user_metadata: {}, app_metadata: { provider: 'github' } } },
      error: null,
    }
    const res = await GET(callback('?code=good-code'))
    await settle()
    expect(res.headers.get('location')).toBe('http://localhost/dashboard')
    const s = await referralState()
    expect(s.invitee).toBeDefined()
    expect(s.invites).toHaveLength(1)
    expect(s.invites[0]).toMatchObject({ inviterId: REFERRER, inviteeId: s.invitee!.id, bonusOps: 5000 })
    expect(s.referrerBonus).toBe(5000)
    expect(s.invitee!.bonus).toBe(5000)
    expect(s.invitee!.referredBy).toBe(REFERRER)
    expect(res.cookies.get('sg_ref')?.value).toBe('')
  })

  it('successful exchange with an unknown referral code: developer created, nothing credited', async () => {
    exchange.result = {
      data: { user: { id: NEW_AUTH_ID, email: NEW_EMAIL, user_metadata: {}, app_metadata: {} } },
      error: null,
    }
    await GET(callback('?code=good-code', 'inv_ffffffffffffffffffffffff'))
    await settle()
    const s = await referralState()
    expect(s.invitee).toBeDefined()
    expect(s.invites).toHaveLength(0)
    expect(s.referrerBonus).toBe(0)
    expect(s.invitee!.bonus).toBe(0)
  })
})
