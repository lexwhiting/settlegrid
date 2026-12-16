/**
 * The usage cron against real SQL (pglite).
 *
 * - Plan-usage warnings: ops this UTC month per developer (every invocation of their
 *   tools, as the usage page counts them) against the tier the usage page shows
 *   (founding members get Scale); one email per level and month.
 * - Month-end catch-up: for two days after a month ends, its levels are still checked
 *   under its keys (a level crossed after its last run; a send left unresolved). The end
 *   of the catch-up is the delivery cutoff: no send for that month starts after it.
 * - Org cost allocations are paused: cost_allocations is neither written nor deleted.
 *
 * The schema is a test-only CREATE TABLE bootstrap of the columns the route reads
 * (no drizzle-kit, no migrations). Redis is an in-memory map; emails are a mock.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi, type Mock } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'
import * as schema from '@/lib/db/schema'

const holder = vi.hoisted(() => ({
  db: null as unknown,
  store: new Map<string, string>(),
  ttl: new Map<string, number | undefined>(),
  send: null as unknown as Mock,
  /** Runs after each SET (to stage a run that stalls once it holds a delivery key). */
  afterSet: null as null | (() => void),
  /** Runs before each SQL query the route sends (to stage a run that stalls before a read). */
  beforeQuery: null as null | ((sql: string) => Promise<void>),
  /** Runs after each SQL query the route sends returns (to stage a run that pauses after a read). */
  afterQuery: null as null | ((sql: string) => Promise<void>),
}))
holder.send = vi.fn(async () => 'sent')

function upstashValue(v: string | undefined): unknown {
  if (v === undefined) return null
  try { return JSON.parse(v) } catch { return v }
}

vi.mock('@/lib/db', () => ({ get db() { return holder.db } }))
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => 'ok' }))
vi.mock('@/lib/redis', () => ({
  getRedis: () => ({
    // Like Upstash: stored JSON comes back parsed
    get: async (k: string) => upstashValue(holder.store.get(k)),
    mget: async (...ks: string[]) => ks.map((k) => upstashValue(holder.store.get(k))),
    set: async (k: string, v: string, opts?: { nx?: boolean; ex?: number }) => {
      if (opts?.nx && holder.store.has(k)) return null
      holder.store.set(k, v)
      holder.ttl.set(k, opts?.ex)
      holder.afterSet?.()
      return 'OK'
    },
    del: async (k: string) => (holder.store.delete(k) ? 1 : 0),
    // Hashes (the per-month plan record), stored as one JSON object per key; like Upstash,
    // HGETALL parses JSON field values and returns null for a missing key
    hset: async (k: string, fields: Record<string, string>) => {
      const h = JSON.parse(holder.store.get(k) ?? '{}') as Record<string, string>
      holder.store.set(k, JSON.stringify({ ...h, ...fields }))
      return Object.keys(fields).length
    },
    hgetall: async (k: string) => {
      const raw = holder.store.get(k)
      if (raw === undefined) return null
      const h = JSON.parse(raw) as Record<string, string>
      return Object.fromEntries(Object.entries(h).map(([f, v]) => [f, upstashValue(v)]))
    },
    expire: async (k: string, secs: number) => { holder.ttl.set(k, secs); return holder.store.has(k) ? 1 : 0 },
    // The delivery's compare-and-set scripts (lib/notification-delivery), atomically; and
    // the route's RECORD_IF_NEWER: write each field only over no reading or an older one
    eval: async (script: string, keys: string[], args: string[]) => {
      if (script.includes("'hget'")) {
        const at = Number(args[0])
        const h = JSON.parse(holder.store.get(keys[0]) ?? '{}') as Record<string, string>
        let n = 0
        for (let i = 2; i < args.length; i += 2) {
          const prev = h[args[i]]
          const p = prev === undefined ? NaN : Number(/^(\d+)\|/.exec(prev)?.[1])
          if (Number.isNaN(p) || p < at) { h[args[i]] = args[i + 1]; n++ }
        }
        holder.store.set(keys[0], JSON.stringify(h))
        holder.ttl.set(keys[0], Number(args[1]))
        return n
      }
      if (holder.store.get(keys[0]) !== args[0]) return 0
      if (script.includes("'set'")) { holder.store.set(keys[0], args[1]); holder.ttl.set(keys[0], Number(args[2])) }
      else holder.store.delete(keys[0])
      return 1
    },
  }),
}))
vi.mock('@/lib/notifications', () => ({
  sendNotificationEmail: (...a: unknown[]) => holder.send(...a),
  sendNotificationEmailResult: (...a: unknown[]) => holder.send(...a),
}))
vi.mock('@/lib/rate-limit', () => ({
  getClientIp: () => 'test-ip',
  apiLimiter: {},
  checkRateLimit: vi.fn().mockResolvedValue({ success: true, limit: 100, remaining: 99, reset: 0 }),
}))

import { GET } from '../route'

const BOOTSTRAP_SQL = `
  SET TIME ZONE 'UTC';
  CREATE TABLE developers (id uuid PRIMARY KEY, email text NOT NULL, name text,
    tier text NOT NULL DEFAULT 'standard', is_founding_member boolean NOT NULL DEFAULT false);
  CREATE TABLE tools (id uuid PRIMARY KEY, developer_id uuid NOT NULL);
  CREATE TABLE invocations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tool_id uuid NOT NULL,
    consumer_id uuid NOT NULL, cost_cents integer NOT NULL DEFAULT 1, is_test boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL);
  CREATE TABLE organizations (id uuid PRIMARY KEY);
  CREATE TABLE organization_members (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL,
    user_id text NOT NULL, role text NOT NULL DEFAULT 'member');
  CREATE TABLE cost_allocations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL,
    department_tag text NOT NULL, service_id text, period_start timestamptz NOT NULL, period_end timestamptz NOT NULL,
    total_cents integer NOT NULL DEFAULT 0, operation_count integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now());
`

const NOW = new Date('2026-11-22T00:00:00.000Z')
const CONSUMER = 'c0000000-0000-4000-8000-000000000001'
// Developers (standard tier: 50,000 ops; 80% = 40,000)
const AT_80 = 'd0000000-0000-4000-8000-000000000001' // 40,000 this month (10,000 of them sandbox calls)
const AT_100 = 'd0000000-0000-4000-8000-000000000002' // 50,000
const FOUNDER = 'd0000000-0000-4000-8000-000000000003' // 45,000, founding member: Scale limit, no warning
const LAST_MONTH = 'd0000000-0000-4000-8000-000000000004' // 39,999 this month + 20,000 in October
const BUILDER = 'd0000000-0000-4000-8000-000000000005' // builder tier (200,000): 45,000 is 22%
const ENTERPRISE = 'd0000000-0000-4000-8000-000000000006' // enterprise, 50,000: no cap, no warning
const ACADEMIC = 'd0000000-0000-4000-8000-000000000007' // academic (500,000): 45,000 is 9%
const LEGACY = 'd0000000-0000-4000-8000-000000000008' // legacy 'starter' = Builder (200,000): 45,000 is 22%
const LATE = 'd0000000-0000-4000-8000-000000000009' // 39,000 this month (78%); crosses 80% at 23:55 on 30 Nov
// Added by the plan-change test only (so the earlier tests' counts are unchanged):
const DOWN = 'd0000000-0000-4000-8000-00000000000a' // Builder (200,000) all November, 45,000 (22%); downgrades on 1 Dec
const UP = 'd0000000-0000-4000-8000-00000000000b' // Standard (50,000), 39,000 (78%), crosses 90% at 23:55 on 30 Nov; upgrades on 1 Dec
const NO_RECORD = 'd0000000-0000-4000-8000-00000000000c' // Standard; November's plan record is lost
// Added by the overlapping-runs test only:
const OVERLAP = 'd0000000-0000-4000-8000-00000000000f' // Builder, 39,000; downgraded between two overlapping runs' reads
// Added by the stalled-run test only:
const DOWN2 = 'd0000000-0000-4000-8000-00000000000d' // Builder all November, 45,000 (22%); downgrades just after midnight
const UP2 = 'd0000000-0000-4000-8000-00000000000e' // Standard, 46,000 (92%) after 23:55 on 30 Nov; upgrades just after midnight
const ORG = 'a0000000-0000-4000-8000-000000000001' // has a member (CONSUMER) who made this month's calls
const OTHER_ORG = 'a0000000-0000-4000-8000-000000000002' // control: no members, no calls
let pg: PGlite

async function calls(dev: string, n: number, at: string, isTest = false) {
  await pg.query(
    `INSERT INTO invocations (tool_id, consumer_id, is_test, created_at)
     SELECT (SELECT id FROM tools WHERE developer_id = $1 LIMIT 1), $2, $3, $4::timestamptz FROM generate_series(1, $5)`,
    [dev, CONSUMER, isTest, at, n],
  )
}

async function run() {
  const res = await GET(new NextRequest('http://localhost:3005/api/cron/aggregate-usage'))
  expect(res.status).toBe(200)
  return res.json()
}

/** A month-plan record value `<readAt>|{tier, limit}` → {tier, limit}. */
const planOf = (v: string) => JSON.parse(v.slice(v.indexOf('|') + 1)) as unknown

const sentTo = () => holder.send.mock.calls.map((c) => (c[0] as { developerId: string }).developerId)

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  pg = new PGlite()
  await pg.waitReady
  await pg.exec(BOOTSTRAP_SQL)
  // The route's queries go through a hook (holder.beforeQuery), so a test can stall a run
  // just before a given read; the test's own setup queries use pg directly.
  const hooked = new Proxy(pg, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return async (...args: Parameters<PGlite['query']>) => {
          await holder.beforeQuery?.(String(args[0]))
          const result = await target.query(...args)
          await holder.afterQuery?.(String(args[0]))
          return result
        }
      }
      const v = Reflect.get(target, prop, receiver)
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
  holder.db = drizzle(hooked, { schema })

  for (const [id, tier, founder] of [
    [AT_80, 'standard', false], [AT_100, 'standard', false], [FOUNDER, 'standard', true],
    [LAST_MONTH, 'standard', false], [BUILDER, 'builder', false], [ENTERPRISE, 'enterprise', false],
    [ACADEMIC, 'academic', false], [LEGACY, 'starter', false], [LATE, 'standard', false],
  ] as const) {
    await pg.query('INSERT INTO developers (id, email, name, tier, is_founding_member) VALUES ($1, $2, $3, $4, $5)', [id, `${id}@example.com`, 'Dev', tier, founder])
    await pg.query('INSERT INTO tools (id, developer_id) VALUES (gen_random_uuid(), $1)', [id])
  }
  await calls(AT_80, 30_000, '2026-11-01T00:00:00Z') // the first instant of the UTC month counts
  await calls(AT_80, 10_000, '2026-11-21T23:00:00Z', true) // sandbox calls count, as on the usage page
  await calls(AT_100, 50_000, '2026-11-15T00:00:00Z')
  await calls(FOUNDER, 45_000, '2026-11-15T00:00:00Z')
  await calls(LAST_MONTH, 39_999, '2026-11-15T00:00:00Z')
  await calls(LAST_MONTH, 20_000, '2026-10-31T23:59:59Z') // last UTC month: doesn't count
  await calls(BUILDER, 45_000, '2026-11-15T00:00:00Z')
  await calls(ENTERPRISE, 50_000, '2026-11-15T00:00:00Z') // over every capped limit but Scale
  await calls(ACADEMIC, 45_000, '2026-11-15T00:00:00Z')
  await calls(LEGACY, 45_000, '2026-11-15T00:00:00Z')
  await calls(LATE, 39_000, '2026-11-15T00:00:00Z')

  // An organization whose member made this month's calls: the paused phase wrote rows for it.
  await pg.query('INSERT INTO organizations (id) VALUES ($1), ($2)', [ORG, OTHER_ORG])
  await pg.query('INSERT INTO organization_members (org_id, user_id) VALUES ($1, $2)', [ORG, CONSUMER])
  await pg.query(`INSERT INTO cost_allocations (org_id, department_tag, period_start, period_end, total_cents, operation_count)
    VALUES ($1, 'default', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 30, 3),
           ($2, 'default', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 30, 3)`, [ORG, OTHER_ORG])
}, 120_000)

beforeEach(() => { holder.send.mockClear() })

afterAll(async () => {
  vi.useRealTimers()
  await pg?.close()
})

describe('cron aggregate-usage (pglite)', () => {
  it('warns each developer at the highest level reached this UTC month, on the tier the usage page shows', async () => {
    const body = await run()
    expect(body.alertsSent).toBe(2)
    expect(sentTo().sort()).toEqual([AT_80, AT_100].sort())
    const byDev = Object.fromEntries(holder.send.mock.calls.map((c) => {
      const a = c[0] as { developerId: string; eventKey: string; subject: string }
      return [a.developerId, a]
    }))
    // Every developer with usage this month has its plan recorded for November's catch-up
    const plans = JSON.parse(holder.store.get('usage-plan:2026-11') ?? '{}') as Record<string, string>
    expect(Object.keys(plans).sort()).toEqual([AT_80, AT_100, FOUNDER, LAST_MONTH, BUILDER, ENTERPRISE, ACADEMIC, LEGACY, LATE].sort())
    expect(planOf(plans[FOUNDER])).toEqual({ tier: 'scale', limit: 2_000_000 })
    expect(planOf(plans[ENTERPRISE])).toEqual({ tier: 'enterprise', limit: null })
    expect(holder.ttl.get('usage-plan:2026-11')).toBeGreaterThanOrEqual((31 + 2) * 24 * 60 * 60)
    expect(byDev[AT_80].eventKey).toBe('usage_alert')
    expect(byDev[AT_80].subject).toMatch(/80%/)
    expect(byDev[AT_100].subject).not.toMatch(/80%|90%/)
    // 50,000 of a 50,000 limit: the limit is reached, not exceeded (honest claims)
    expect(byDev[AT_100].subject).toMatch(/reached/)
    expect(`${byDev[AT_100].subject} ${(byDev[AT_100] as unknown as { html: string }).html}`).not.toMatch(/exceed/i)
    expect([...holder.store.keys()].filter((k) => k.startsWith('usage-alert:')).sort()).toEqual([
      `usage-alert:${AT_80}:2026-11:80`,
      `usage-alert:${AT_100}:2026-11:100`,
    ].sort())
  }, 30_000)

  it('sends nothing again for a level already sent this month', async () => {
    const body = await run()
    expect(body.alertsSent).toBe(0)
    expect(holder.send).not.toHaveBeenCalled()
  }, 30_000)

  it('sends the next level once it is reached', async () => {
    await calls(AT_80, 5_000, '2026-11-21T23:30:00Z') // 45,000 = 90%
    const body = await run()
    expect(body.alertsSent).toBe(1)
    expect(sentTo()).toEqual([AT_80])
    expect((holder.send.mock.calls[0][0] as { subject: string }).subject).toMatch(/90%/)
  }, 30_000)

  it('a refused send is sent by the next run; an uncertain one is recorded ambiguous, not resent; an opt-out is not counted or retried', async () => {
    holder.store.clear()
    holder.send.mockImplementation(async (a: { developerId: string }) => (a.developerId === AT_100 ? 'not_sent' : 'opted_out'))
    try {
      const first = await run()
      expect(first).toMatchObject({ alertsSent: 0, failed: 1, skipped: 1 })
      // AT_100 not recorded (nothing went out), so it is tried again
      expect([...holder.store.keys()].filter((k) => k.startsWith('usage-alert:'))).toEqual([`usage-alert:${AT_80}:2026-11:90`])
    } finally {
      holder.send.mockImplementation(async () => 'sent')
    }
    holder.send.mockClear()
    const second = await run()
    expect(second).toMatchObject({ alertsSent: 1, failed: 0, skipped: 0 })
    expect(sentTo()).toEqual([AT_100])

    holder.store.clear()
    holder.send.mockImplementation(async (a: { developerId: string }) => (a.developerId === AT_100 ? 'unknown' : 'sent'))
    try {
      expect(await run()).toMatchObject({ alertsSent: 1, failed: 1 })
      expect(holder.store.get(`usage-alert:${AT_100}:2026-11:100`)).toBe('ambiguous')
    } finally {
      holder.send.mockImplementation(async () => 'sent')
    }
    holder.send.mockClear()
    expect(await run()).toMatchObject({ alertsSent: 0, failed: 0 })
    expect(holder.send).not.toHaveBeenCalled() // never resent
  }, 30_000)

  it('a run killed mid-send: busy while recent, then given up once as ambiguous; never sent twice', async () => {
    holder.store.clear()
    holder.store.set(`usage-alert:${AT_100}:2026-11:100`, `sending:dead-run:${Date.now() - 5 * 60 * 1000}`)
    holder.send.mockClear()
    const first = await run()
    expect(sentTo()).toEqual([AT_80]) // AT_100 is busy
    expect(first).toMatchObject({ alertsSent: 1, failed: 0 })
    vi.setSystemTime(new Date(NOW.getTime() + 2 * 60 * 60 * 1000))
    try {
      holder.send.mockClear()
      expect(await run()).toMatchObject({ alertsSent: 0, failed: 1 }) // logged as ambiguous
      expect(holder.store.get(`usage-alert:${AT_100}:2026-11:100`)).toBe('ambiguous')
      expect(await run()).toMatchObject({ failed: 0 })
      expect(holder.send).not.toHaveBeenCalled()
    } finally {
      vi.setSystemTime(NOW)
    }
  }, 30_000)

  it("a level crossed after the month's last run is sent on the 1st, under that month's key and naming the month", async () => {
    holder.store.clear()
    vi.setSystemTime(new Date('2026-11-30T23:50:00.000Z')) // November's last run
    try {
      await run()
      expect(sentTo()).not.toContain(LATE) // 78%
      await calls(LATE, 1_500, '2026-11-30T23:55:00Z') // 40,500 = 81%, after the last run
      holder.send.mockClear()
      vi.setSystemTime(new Date('2026-12-01T00:50:00.000Z')) // December's first run
      const body = await run()
      expect(body).toMatchObject({ period: '2026-12-01T00:00:00.000Z', caughtUp: '2026-11-01T00:00:00.000Z', alertsSent: 1 })
      expect(sentTo()).toEqual([LATE])
      const sent = holder.send.mock.calls[0][0] as { subject: string; idempotencyKey: string }
      expect(sent.idempotencyKey).toBe(`usage-alert:${LATE}:2026-11:80`)
      expect(sent.subject).toContain('November 2026')
      expect(sent.subject).toContain('81%') // 40,500 of 50,000: the real figure, not the 80% threshold
      expect((sent as unknown as { html: string }).html).toContain('<strong>81%</strong>')
      expect((sent as unknown as { html: string }).html).not.toContain('<strong>80%</strong>')
      holder.send.mockClear()
      await run()
      expect(holder.send).not.toHaveBeenCalled() // once only

      // November's records outlive November and its two-day catch-up
      expect(holder.ttl.get(`usage-alert:${LATE}:2026-11:80`)).toBeGreaterThanOrEqual((31 + 2) * 24 * 60 * 60)

      // November is still checked for two days, so a missed run or two loses nothing...
      vi.setSystemTime(new Date('2026-12-02T23:50:00.000Z'))
      expect((await run()).caughtUp).toBe('2026-11-01T00:00:00.000Z')
      expect(holder.send).not.toHaveBeenCalled()

      // ...and once the catch-up is over, it is no longer checked (December has no calls)
      holder.store.clear()
      vi.setSystemTime(new Date('2026-12-03T00:00:00.000Z'))
      const after = await run()
      expect(after.caughtUp).toBeUndefined()
      expect(holder.send).not.toHaveBeenCalled()
    } finally {
      vi.setSystemTime(NOW)
    }
  }, 60_000)

  it("a run that stalls into the end of the catch-up sends nothing for the month that ended (the cutoff), and keeps no record", async () => {
    holder.store.clear()
    // November's last run records each developer's November plan; drop its sends' records
    // so the catch-up below has warnings to try
    vi.setSystemTime(new Date('2026-11-30T23:50:00.000Z'))
    await run()
    for (const k of [...holder.store.keys()]) if (k.startsWith('usage-alert:')) holder.store.delete(k)
    expect(holder.store.has('usage-plan:2026-11')).toBe(true)
    holder.send.mockClear()
    vi.setSystemTime(new Date('2026-12-02T23:59:59.000Z')) // November is still being caught up on
    // The run takes each delivery key, then stalls past the catch-up's end (the cutoff)
    holder.afterSet = () => vi.setSystemTime(new Date('2026-12-03T00:00:01.000Z'))
    try {
      const body = await run()
      expect(body.caughtUp).toBe('2026-11-01T00:00:00.000Z')
      expect(holder.send).not.toHaveBeenCalled()
      expect(body.alertsSent).toBe(0)
      expect(body.skipped).toBeGreaterThan(0)
      expect([...holder.store.keys()].filter((k) => k.startsWith('usage-alert:'))).toEqual([])
    } finally {
      holder.afterSet = null
      vi.setSystemTime(NOW)
    }
  }, 60_000)

  it("a run that crosses midnight never sends last month's totals as 'this month'; the catch-up sends them naming the month", async () => {
    holder.store.clear()
    vi.setSystemTime(new Date('2026-11-30T23:59:59.000Z')) // November's last run starts...
    // ...and crosses midnight once it holds each delivery key
    holder.afterSet = () => vi.setSystemTime(new Date('2026-12-01T00:00:01.000Z'))
    try {
      const body = await run()
      expect(body.caughtUp).toBeUndefined() // November was the current month when it began
      expect(holder.send).not.toHaveBeenCalled()
      expect([...holder.store.keys()].filter((k) => k.startsWith('usage-alert:'))).toEqual([])
    } finally {
      holder.afterSet = null
    }
    try {
      vi.setSystemTime(new Date('2026-12-01T00:50:00.000Z')) // December's first run: the catch-up
      const next = await run()
      expect(next.caughtUp).toBe('2026-11-01T00:00:00.000Z')
      expect(holder.send).toHaveBeenCalled()
      for (const [arg] of holder.send.mock.calls as [{ subject: string; html: string }][]) {
        expect(arg.subject).toContain('November 2026')
        expect(arg.html).not.toContain('this month')
      }
    } finally {
      vi.setSystemTime(NOW)
    }
  }, 60_000)

  it("a send refused just before midnight is tried again after the rollover, under that month's key", async () => {
    holder.store.clear()
    holder.send.mockImplementation(async (a: { developerId: string }) => (a.developerId === AT_100 ? 'not_sent' : 'sent'))
    try {
      vi.setSystemTime(new Date('2026-11-30T23:50:00.000Z'))
      await run()
      expect(holder.store.has(`usage-alert:${AT_100}:2026-11:100`)).toBe(false)
      holder.send.mockImplementation(async () => 'sent')
      holder.send.mockClear()
      vi.setSystemTime(new Date('2026-12-01T00:50:00.000Z'))
      const body = await run()
      expect(sentTo()).toEqual([AT_100])
      expect(holder.send.mock.calls[0][0]).toMatchObject({ idempotencyKey: `usage-alert:${AT_100}:2026-11:100` })
      expect((holder.send.mock.calls[0][0] as { subject: string }).subject).toContain('November 2026')
      expect(body).toMatchObject({ alertsSent: 1 })
    } finally {
      holder.send.mockImplementation(async () => 'sent')
      vi.setSystemTime(NOW)
    }
  }, 60_000)

  it("the catch-up judges a month against the plan the developer had in it, not today's plan; with no record of it, it sends nothing", async () => {
    holder.store.clear()
    for (const [id, tier] of [[DOWN, 'builder'], [UP, 'standard'], [NO_RECORD, 'standard']] as const) {
      await pg.query('INSERT INTO developers (id, email, name, tier, is_founding_member) VALUES ($1, $2, $3, $4, false)', [id, `${id}@example.com`, 'Dev', tier])
      await pg.query('INSERT INTO tools (id, developer_id) VALUES (gen_random_uuid(), $1)', [id])
    }
    await calls(DOWN, 45_000, '2026-11-20T00:00:00Z')
    await calls(UP, 39_000, '2026-11-20T00:00:00Z')
    await calls(NO_RECORD, 46_000, '2026-11-20T00:00:00Z')
    try {
      vi.setSystemTime(new Date('2026-11-30T23:50:00.000Z')) // November's last run
      await run()
      const plans = JSON.parse(holder.store.get('usage-plan:2026-11') ?? '{}') as Record<string, string>
      expect(planOf(plans[DOWN])).toEqual({ tier: 'builder', limit: 200_000 })
      expect(planOf(plans[UP])).toEqual({ tier: 'standard', limit: 50_000 })
      expect(sentTo()).not.toContain(DOWN) // 22% of Builder
      expect(sentTo()).not.toContain(UP) // 78%
      expect(sentTo()).toContain(NO_RECORD) // 92% this month: sent, under November's key
      await calls(UP, 7_000, '2026-11-30T23:55:00Z') // 46,000 = 92% of Standard, after the last run

      // After the month ended: DOWN moves to Standard (45,000 would read as 90%), UP to
      // Builder (46,000 would read as 23%), and NO_RECORD's plan record is lost
      await pg.query(`UPDATE developers SET tier = 'standard' WHERE id = $1`, [DOWN])
      await pg.query(`UPDATE developers SET tier = 'builder' WHERE id = $1`, [UP])
      holder.store.delete(`usage-alert:${NO_RECORD}:2026-11:90`)
      const plans2 = JSON.parse(holder.store.get('usage-plan:2026-11')!) as Record<string, string>
      delete plans2[NO_RECORD]
      holder.store.set('usage-plan:2026-11', JSON.stringify(plans2))
      holder.send.mockClear()

      vi.setSystemTime(new Date('2026-12-01T00:50:00.000Z')) // December's first run: the catch-up
      const body = await run()
      expect(body.caughtUp).toBe('2026-11-01T00:00:00.000Z')
      expect(sentTo()).not.toContain(DOWN) // a downgrade never invents a November warning
      expect(sentTo()).not.toContain(NO_RECORD) // no record of November's plan: no guess
      const up = (holder.send.mock.calls as [{ developerId: string; subject: string; html: string; idempotencyKey: string }][])
        .map(([a]) => a).filter((a) => a.developerId === UP)
      expect(up).toHaveLength(1) // an upgrade never suppresses one crossed in November
      expect(up[0].idempotencyKey).toBe(`usage-alert:${UP}:2026-11:90`)
      expect(up[0].subject).toContain('92%')
      expect(up[0].subject).toContain('November 2026')
      expect(up[0].html).toContain('46,000 of 50,000')
      expect(body.skipped).toBeGreaterThanOrEqual(1)
    } finally {
      vi.setSystemTime(NOW)
    }
  }, 60_000)

  it("a run that stalls across midnight before reading plans never records next month's plans as the month's; the catch-up uses the month's last valid record", async () => {
    holder.store.clear()
    for (const [id, tier] of [[DOWN2, 'builder'], [UP2, 'standard']] as const) {
      await pg.query('INSERT INTO developers (id, email, name, tier, is_founding_member) VALUES ($1, $2, $3, $4, false)', [id, `${id}@example.com`, 'Dev', tier])
      await pg.query('INSERT INTO tools (id, developer_id) VALUES (gen_random_uuid(), $1)', [id])
    }
    await calls(DOWN2, 45_000, '2026-11-20T00:00:00Z')
    await calls(UP2, 39_000, '2026-11-20T00:00:00Z')
    try {
      vi.setSystemTime(new Date('2026-11-30T23:50:00.000Z')) // November's last full run
      await run()
      expect(sentTo()).not.toContain(DOWN2) // 22% of Builder
      expect(sentTo()).not.toContain(UP2) // 78%
      await calls(UP2, 7_000, '2026-11-30T23:55:00Z') // 46,000 = 92% of Standard, after that run

      // The next run starts in November and stalls just before it reads the developers'
      // plans; meanwhile the month ends and both developers change plan
      let staged = false
      holder.beforeQuery = async (q) => {
        if (staged || !/from "developers"/i.test(q)) return
        staged = true
        vi.setSystemTime(new Date('2026-12-01T00:00:05.000Z'))
        await pg.query(`UPDATE developers SET tier = 'standard' WHERE id = $1`, [DOWN2])
        await pg.query(`UPDATE developers SET tier = 'builder' WHERE id = $1`, [UP2])
      }
      vi.setSystemTime(new Date('2026-11-30T23:59:59.000Z'))
      holder.send.mockClear()
      const stalled = await run()
      holder.beforeQuery = null
      expect(staged).toBe(true)
      expect(stalled.caughtUp).toBeUndefined() // it began in November
      expect(sentTo()).not.toContain(DOWN2)
      expect(sentTo()).not.toContain(UP2)
      // November's record still holds the plans read inside November
      const plans = JSON.parse(holder.store.get('usage-plan:2026-11') ?? '{}') as Record<string, string>
      expect(planOf(plans[DOWN2])).toEqual({ tier: 'builder', limit: 200_000 })
      expect(planOf(plans[UP2])).toEqual({ tier: 'standard', limit: 50_000 })

      holder.send.mockClear()
      vi.setSystemTime(new Date('2026-12-01T00:50:00.000Z')) // December's first run: the catch-up
      const body = await run()
      expect(body.caughtUp).toBe('2026-11-01T00:00:00.000Z')
      expect(sentTo()).not.toContain(DOWN2) // the downgrade never invents a November warning
      const up = (holder.send.mock.calls as [{ developerId: string; subject: string; idempotencyKey: string }][])
        .map(([a]) => a).filter((a) => a.developerId === UP2)
      expect(up).toHaveLength(1) // the upgrade never suppresses the one crossed in November
      expect(up[0].idempotencyKey).toBe(`usage-alert:${UP2}:2026-11:90`)
      expect(up[0].subject).toContain('92%')
    } finally {
      holder.beforeQuery = null
      vi.setSystemTime(NOW)
    }
  }, 60_000)

  it("overlapping runs keep the newest reading of a plan, whichever writes last; the catch-up uses it", async () => {
    holder.store.clear()
    await pg.query(`INSERT INTO developers (id, email, name, tier, is_founding_member) VALUES ($1, $2, 'Dev', 'builder', false)`, [OVERLAP, `${OVERLAP}@example.com`])
    await pg.query('INSERT INTO tools (id, developer_id) VALUES (gen_random_uuid(), $1)', [OVERLAP])
    await calls(OVERLAP, 39_000, '2026-11-20T00:00:00Z')
    try {
      // Run A reads the plans (Builder) and pauses. Meanwhile the developer downgrades to
      // Standard and run B reads and records the new plan. Then A writes its older reading.
      let staged = false
      let inner: Awaited<ReturnType<typeof run>> | null = null
      holder.afterQuery = async (q) => {
        if (staged || !/from "developers"/i.test(q)) return
        staged = true
        await pg.query(`UPDATE developers SET tier = 'standard' WHERE id = $1`, [OVERLAP])
        inner = await run() // run B, start to finish
        const mid = JSON.parse(holder.store.get('usage-plan:2026-11') ?? '{}') as Record<string, string>
        expect(planOf(mid[OVERLAP])).toEqual({ tier: 'standard', limit: 50_000 }) // B recorded Standard
      }
      vi.setSystemTime(new Date('2026-11-30T23:40:00.000Z'))
      await run() // run A
      holder.afterQuery = null
      expect(staged).toBe(true)
      expect(inner).not.toBeNull()
      expect(sentTo()).not.toContain(OVERLAP) // 78% of Standard, 19.5% of Builder: no warning yet
      const plans = JSON.parse(holder.store.get('usage-plan:2026-11') ?? '{}') as Record<string, string>
      expect(planOf(plans[OVERLAP])).toEqual({ tier: 'standard', limit: 50_000 }) // A's older reading did not win

      await calls(OVERLAP, 7_000, '2026-11-30T23:55:00Z') // 46,000 = 92% of Standard, after the month's last run
      holder.send.mockClear()
      vi.setSystemTime(new Date('2026-12-01T00:50:00.000Z')) // December's first run: the catch-up
      expect((await run()).caughtUp).toBe('2026-11-01T00:00:00.000Z')
      const sent = (holder.send.mock.calls as [{ developerId: string; subject: string; idempotencyKey: string }][])
        .map(([a]) => a).filter((a) => a.developerId === OVERLAP)
      expect(sent).toHaveLength(1)
      expect(sent[0].idempotencyKey).toBe(`usage-alert:${OVERLAP}:2026-11:90`)
      expect(sent[0].subject).toContain('92%')
    } finally {
      holder.afterQuery = null
      vi.setSystemTime(NOW)
    }
  }, 60_000)

  it('leaves cost_allocations alone (paused), though an organization has members with calls', async () => {
    const snapshot = async () =>
      (await pg.query('SELECT * FROM cost_allocations ORDER BY org_id, id')).rows
    const before = await snapshot()
    // The active organization's row and the control's row are both there to be touched.
    expect(before.map((r) => (r as { org_id: string }).org_id)).toEqual([ORG, OTHER_ORG])
    await run()
    expect(await snapshot()).toEqual(before) // nothing written, changed or deleted
  })
})
