/**
 * #153 evidence: the sg_ref referral is applied by /auth/callback ONLY after a
 * successful Supabase code exchange, and only for a newly created developer.
 * Runs the real GET handler against real Postgres (pglite), so the referral's
 * database effects (signup_invites row, both bonus balances, referred_by) are
 * observed, not mocked. Only the Supabase client (no network), email, logger
 * and audit writer are faked.
 *
 * Synchronization: the callback starts processSignupInvite without awaiting it.
 * Instead of waiting a fixed time, every statement sent to pglite is recorded
 * and every query or transaction is counted while in flight. drain() returns
 * only when nothing is in flight (checked across a macrotask, so continuations
 * that would start the next query have run). Whether referral processing was
 * scheduled at all is read from the recorded SQL: it always begins with the
 * lookup `"invite_code" = $1`, and each run ends in exactly one terminal log.
 *
 * Schema: a test-only CREATE TABLE fixture (no drizzle-kit, no migrations) of
 * the three tables the callback touches. Every column of developers and
 * consumers is listed because drizzle's INSERT names all of a table's columns;
 * it mirrors lib/db/schema.ts (column names, types, NOT NULL, defaults, the
 * unique invite_code and the unique invitee index the idempotency relies on).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { eq } from 'drizzle-orm'
import { NextRequest } from 'next/server'

const BOOTSTRAP_SQL = `
CREATE TABLE "developers" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "email" text NOT NULL UNIQUE,
  "name" text,
  "slug" text UNIQUE,
  "supabase_user_id" text UNIQUE,
  "password_hash" text,
  "tier" text NOT NULL DEFAULT 'standard',
  "stripe_connect_id" text,
  "stripe_connect_status" text NOT NULL DEFAULT 'not_started',
  "stripe_customer_id" text,
  "stripe_subscription_id" text,
  "balance_cents" integer NOT NULL DEFAULT 0,
  "under_review_cents" integer NOT NULL DEFAULT 0,
  "payout_schedule" text NOT NULL DEFAULT 'monthly',
  "payout_minimum_cents" integer NOT NULL DEFAULT 2500,
  "notification_preferences" jsonb NOT NULL DEFAULT '{}',
  "notification_webhooks" jsonb NOT NULL DEFAULT '{}',
  "log_retention_days" integer NOT NULL DEFAULT 90,
  "webhook_log_retention_days" integer NOT NULL DEFAULT 7,
  "audit_log_retention_days" integer NOT NULL DEFAULT 90,
  "public_profile" boolean NOT NULL DEFAULT false,
  "public_bio" text,
  "avatar_url" text,
  "invite_code" text UNIQUE,
  "referred_by_developer_id" uuid,
  "bonus_ops_balance" integer NOT NULL DEFAULT 0,
  "is_founding_member" boolean NOT NULL DEFAULT false,
  "founding_member_at" timestamp with time zone,
  "onboarding_paused" boolean NOT NULL DEFAULT false,
  "onboarding_paused_at" timestamp with time zone,
  "onboarding_paused_reason" text,
  "payout_schedule_synced_at" timestamp with time zone,
  "payout_schedule_weekday" text,
  "payout_schedule_month_day" integer,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE TABLE "consumers" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "email" text NOT NULL UNIQUE,
  "supabase_user_id" text UNIQUE,
  "password_hash" text,
  "stripe_customer_id" text,
  "default_payment_method_id" text,
  "referral_code" text UNIQUE,
  "referred_by_consumer_id" uuid,
  "global_balance_cents" integer NOT NULL DEFAULT 0,
  "academic_granted_at" timestamp with time zone,
  "auto_refill_pack_id" text,
  "auto_refill_trigger_cents" integer,
  "newsletter_subscribed" boolean NOT NULL DEFAULT true,
  "newsletter_frequency" text NOT NULL DEFAULT 'weekly',
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE TABLE "signup_invites" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "inviter_id" uuid NOT NULL REFERENCES "developers"("id") ON DELETE CASCADE,
  "invitee_id" uuid NOT NULL REFERENCES "developers"("id") ON DELETE CASCADE,
  "bonus_ops" integer NOT NULL DEFAULT 5000,
  "inviter_credited" boolean NOT NULL DEFAULT false,
  "invitee_credited" boolean NOT NULL DEFAULT false,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX "signup_invites_invitee_unique_idx" ON "signup_invites" ("invitee_id");
`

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
import { logger } from '@/lib/logger'
import * as schema from '@/lib/db/schema'

let pg: PGlite
let db: ReturnType<typeof drizzle>

const REFERRER = '00000000-0000-0000-0000-0000000000a1'
const REF_CODE = 'inv_0123456789abcdef01234567'
const NEW_EMAIL = 'new.dev@example.com'
const NEW_AUTH_ID = 'auth-user-new-1'

// ── pass-through tracking of every pglite call (see header) ──────────────────
const sqlLog: string[] = []
let inflight = 0
function track<T>(p: Promise<T>): Promise<T> {
  inflight += 1
  return p.finally(() => {
    inflight -= 1
  })
}
function instrument(client: PGlite): void {
  const query = client.query.bind(client)
  client.query = ((sql: string, ...rest: unknown[]) => {
    sqlLog.push(sql)
    return track((query as (...a: unknown[]) => Promise<unknown>)(sql, ...rest))
  }) as typeof client.query
  const transaction = client.transaction.bind(client)
  client.transaction = ((cb: (tx: Parameters<Parameters<PGlite['transaction']>[0]>[0]) => Promise<unknown>) =>
    track(
      transaction(async (tx) => {
        const txQuery = tx.query.bind(tx)
        tx.query = ((sql: string, ...rest: unknown[]) => {
          sqlLog.push(sql)
          return (txQuery as (...a: unknown[]) => Promise<unknown>)(sql, ...rest)
        }) as typeof tx.query
        return cb(tx)
      }),
    )) as typeof client.transaction
}

const nextMacrotask = () => new Promise<void>((r) => setImmediate(r))

/** Resolves once no pglite query or transaction is in flight. Not a timer. */
async function drain(): Promise<void> {
  for (let i = 0; i < 10_000; i++) {
    await nextMacrotask()
    if (inflight === 0) {
      await nextMacrotask()
      if (inflight === 0) return
    }
  }
  throw new Error(`pglite work still in flight (${inflight})`)
}

/** Number of times referral processing started (its first statement). */
const referralLookups = () => sqlLog.filter((q) => /"invite_code" = \$1/.test(q)).length
/** Statements that touched the invites table. */
const inviteStatements = () => sqlLog.filter((q) => /signup_invites/.test(q)).length
const infoEvents = (msg: string) => vi.mocked(logger.info).mock.calls.filter((c) => c[0] === msg).length
const warnEvents = (msg: string) => vi.mocked(logger.warn).mock.calls.filter((c) => c[0] === msg).length

beforeAll(async () => {
  pg = new PGlite()
  await pg.waitReady
  await pg.exec(BOOTSTRAP_SQL)
  instrument(pg)
  db = drizzle(pg, { schema })
  holder.db = db
}, 60_000)

afterAll(async () => {
  await drain()
  await pg?.close()
})

beforeEach(async () => {
  await drain()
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
  sqlLog.length = 0
})

function callback(query: string, ref: string | null = REF_CODE): NextRequest {
  const headers: Record<string, string> = {}
  if (ref) headers.cookie = `sg_ref=${ref}`
  return new NextRequest(`http://localhost/auth/callback${query}`, { headers })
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

const NEW_USER = { id: NEW_AUTH_ID, email: NEW_EMAIL, user_metadata: {}, app_metadata: { provider: 'github' } }

async function inviteCount(): Promise<number> {
  return (await db.select().from(schema.signupInvites)).length
}

describe('/auth/callback applies sg_ref only after a successful code exchange', () => {
  it('missing code: redirects to login, no exchange, referral not applied', async () => {
    const res = await GET(callback(''))
    await drain()
    expect(res.headers.get('location')).toBe('http://localhost/login?error=missing_code')
    expect(exchange.calls).toBe(0)
    expect(referralLookups()).toBe(0)
    expect(inviteStatements()).toBe(0)
    const s = await referralState()
    expect(s.invites).toHaveLength(0)
    expect(s.referrerBonus).toBe(0)
    expect(s.invitee).toBeUndefined()
  })

  it('exchange returns an error: redirects to login, referral not applied, no developer created', async () => {
    exchange.result = { data: { user: null }, error: { message: 'invalid grant' } }
    const res = await GET(callback('?code=bad-code'))
    await drain()
    expect(exchange.calls).toBe(1)
    expect(res.headers.get('location')).toBe('http://localhost/login?error=auth_failed')
    expect(referralLookups()).toBe(0)
    expect(inviteStatements()).toBe(0)
    const s = await referralState()
    expect(s.invites).toHaveLength(0)
    expect(s.referrerBonus).toBe(0)
    expect(s.invitee).toBeUndefined()
  })

  it('exchange returns no user (and no error): redirects to login, referral not applied', async () => {
    exchange.result = { data: { user: null }, error: null }
    const res = await GET(callback('?code=no-user'))
    await drain()
    expect(res.headers.get('location')).toBe('http://localhost/login?error=auth_failed')
    expect(referralLookups()).toBe(0)
    expect(inviteStatements()).toBe(0)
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
    await drain()
    expect(res.headers.get('location')).toBe('http://localhost/dashboard')
    expect(referralLookups()).toBe(1)
    expect(infoEvents('invite.processed')).toBe(1)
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
    await drain()
    expect(referralLookups()).toBe(1)
    expect(warnEvents('invite.invalid_code')).toBe(1)
    expect(inviteStatements()).toBe(0)
    const s = await referralState()
    expect(s.invitee).toBeDefined()
    expect(s.invites).toHaveLength(0)
    expect(s.referrerBonus).toBe(0)
    expect(s.invitee!.bonus).toBe(0)
  })

  it('existing developer (same auth identity) with a valid sg_ref: no referral, no bonus', async () => {
    await db.insert(schema.developers).values({ email: NEW_EMAIL, supabaseUserId: NEW_AUTH_ID, updatedAt: new Date() })
    exchange.result = { data: { user: NEW_USER }, error: null }
    const res = await GET(callback('?code=good-code'))
    await drain()
    expect(res.headers.get('location')).toBe('http://localhost/dashboard')
    expect(referralLookups()).toBe(0)
    expect(inviteStatements()).toBe(0)
    const s = await referralState()
    expect(s.invites).toHaveLength(0)
    expect(s.referrerBonus).toBe(0)
    expect(s.invitee!.bonus).toBe(0)
    expect(s.invitee!.referredBy).toBeNull()
  })

  it('existing developer matched by email (account relink) with a valid sg_ref: no referral, no bonus', async () => {
    await db.insert(schema.developers).values({ email: NEW_EMAIL, updatedAt: new Date() })
    exchange.result = { data: { user: NEW_USER }, error: null }
    await GET(callback('?code=good-code'))
    await drain()
    expect(referralLookups()).toBe(0)
    expect(inviteStatements()).toBe(0)
    const s = await referralState()
    expect(s.invites).toHaveLength(0)
    expect(s.referrerBonus).toBe(0)
    expect(s.invitee!.bonus).toBe(0)
    expect(s.invitee!.referredBy).toBeNull()
  })

  it('repeated successful callbacks for the same identity: one invite, one bonus per participant', async () => {
    exchange.result = { data: { user: NEW_USER }, error: null }
    await GET(callback('?code=good-code-1'))
    await drain()
    await GET(callback('?code=good-code-2'))
    await drain()
    await GET(callback('?code=good-code-3'))
    await drain()
    // Only the first callback creates the developer, so processing is scheduled once.
    expect(referralLookups()).toBe(1)
    expect(infoEvents('invite.processed')).toBe(1)
    expect(await inviteCount()).toBe(1)
    const s = await referralState()
    expect(s.referrerBonus).toBe(5000)
    expect(s.invitee!.bonus).toBe(5000)
    expect(s.invitee!.referredBy).toBe(REFERRER)
  })
})
