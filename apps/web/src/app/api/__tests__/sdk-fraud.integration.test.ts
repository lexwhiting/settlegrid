/**
 * What the fraud check does to charges on the SDK path: the real routes, fraud check, SDK, proxy and anomaly detection job on
 * pglite. Redis is a stand-in that expires keys by the faked clock. Rate limits, key hashing, email and logging are faked.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { drizzle as drizzleServer } from 'drizzle-orm/postgres-js'
import { NextRequest } from 'next/server'

const holder = vi.hoisted(() => ({ db: null as unknown, isStoreDown: false, isStoreSilent: false, stuckResults: 0, sendsTwice: false, late: null as (() => void)[] | null, hold: null as Promise<void> | null, entries: new Map<string, { value: unknown; until: number }>() }))

vi.mock('@/lib/db', () => ({
  get db() {
    // A result that gets no answer. Its transaction is given up, since pglite has one connection.
    const stuck = new Error('no answer')
    const never = (err: unknown) => (err === stuck ? new Promise<never>(() => {}) : Promise.reject(err))
    const over = <T extends Pick<ReturnType<typeof drizzle>, 'update'>>(to: T, noAnswer: () => Promise<never>): T => new Proxy(to, {
      get: (_to, name) => (name === 'update' ? (table: typeof invocations) => (table === invocations && holder.stuckResults-- > 0 ? { set: () => ({ where: noAnswer }) } : to.update(table)) : Reflect.get(to, name, to)),
    })
    const db = holder.db as ReturnType<typeof drizzle>
    const transaction: typeof db.transaction = (run, config) => db.transaction((tx) => run(over(tx, () => Promise.reject(stuck))), config).catch(never)
    return over(Object.assign(Object.create(db), { transaction }) as typeof db, () => new Promise<never>(() => {}))
  },
}))
vi.mock('@/lib/redis', () => {
  const { entries } = holder
  const read = (key: string) => {
    if ((entries.get(key)?.until ?? 0) <= Date.now()) entries.delete(key)
    return entries.get(key)
  }
  const change = <T>(key: string, by: (old: T | undefined) => T) => {
    const { value: old, until = Infinity } = read(key) ?? {}
    entries.set(key, { value: by(old as T | undefined), until })
    return entries.get(key)!.value as T
  }
  const commands = {
    zadd: (key: string, { score, member }: { score: number; member: number }) => change<Map<number, number>>(key, (set = new Map()) => set.set(member, score)).size,
    zremrangebyscore: (key: string, from: number, to: number) => void change<Map<number, number>>(key, (set = new Map()) => new Map([...set].filter(([, score]) => score < from || score > to))),
    zcount: (key: string, over: string) => [...((read(key)?.value as Map<number, number>)?.values() ?? [])].filter((score) => score > Number(over.slice(1))).length,
    get: (key: string) => read(key)?.value ?? null,
    set: (key: string, value: unknown, options: { ex?: number; nx?: boolean } = {}) => {
      if (options.nx && read(key)) return null
      entries.set(key, { value, until: options.ex ? Date.now() + options.ex * 1000 : Infinity })
      return 'OK'
    },
    del: (key: string) => (entries.delete(key) ? 1 : 0),
    incr: (key: string) => change<number>(key, (n = 0) => n + 1),
    incrbyfloat: (key: string, by: number) => change<number>(key, (n = 0) => n + by),
    expire: (key: string, seconds: number, option?: 'NX') => {
      const entry = read(key)
      if (!entry || (option === 'NX' && entry.until !== Infinity)) return 0
      entry.until = Date.now() + seconds * 1000
      return 1
    },
    sadd: (key: string, member: string) => change<Set<string>>(key, (set = new Set()) => set.add(member)).size,
    scard: (key: string) => (read(key)?.value as Set<string>).size,
    lpush: (key: string, item: number) => change<number[]>(key, (list = []) => [item, ...list]).length,
    ltrim: (key: string, from: number, to: number) => void change<number[]>(key, (list = []) => list.slice(from, to + 1)),
    lrange: (key: string, from: number, to: number) => (read(key)?.value as number[]).slice(from, to + 1),
  }
  type Command = (...args: unknown[]) => unknown
  const client = {
    ...Object.fromEntries(Object.entries(commands).map(([name, run]) => [name, async (...args: unknown[]) => {
      if (holder.isStoreSilent) await new Promise(() => {})
      if (holder.isStoreDown) throw new Error('store down')
      if (holder.sendsTwice) (run as Command)(...args) // the client does this if the answer is lost
      return (run as Command)(...args)
    }])),
    pipeline: () => {
      const queue: (() => unknown)[] = []
      return new Proxy({}, {
        get: (_target, name: string, self) => (...args: unknown[]) => {
          if (name === 'exec' && holder.isStoreSilent) return new Promise(() => {})
          if (name === 'zadd' && holder.late) return { expire: () => ({ exec: () => new Promise((done) => holder.late!.push(() => done(self.zadd(...args).expire(args[0], 120).exec()))) }) }
          if (name === 'exec') return holder.isStoreDown ? Promise.reject(new Error('store down')) : Promise.resolve(queue.map((run) => run()))
          queue.push(() => (commands as unknown as Record<string, Command>)[name](...args))
          return self
        },
      })
    },
  }
  return { getRedis: () => client, tryRedis: (run: () => Promise<unknown>) => run().catch(() => null) }
})
vi.mock('@/lib/fraud', async (original) => {
  const real = await original<typeof import('@/lib/fraud')>()
  return { ...real, detectFraud: async (call: Parameters<typeof real.detectFraud>[0]) => real.detectFraud(call).then(async (result) => { await holder.hold; return result }) }
})
vi.mock('@/lib/crypto', () => ({ apiKeyHashCandidates: (key: string) => [key] }))
const allow = vi.hoisted(() => async () => ({ success: true }))
vi.mock('@/lib/rate-limit', async (original) => ({ getTierLimits: (await original<typeof import('@/lib/rate-limit')>()).getTierLimits, sdkLimiter: {}, apiLimiter: {}, checkRateLimit: allow, checkTieredRateLimit: allow, getClientIp: () => '203.0.113.9' }))
vi.mock('@/lib/email', () => ({ suspiciousActivityEmail: () => ({ subject: 's', html: 'h' }), baseEmailTemplate: () => '', accountLockedEmail: vi.fn(), sendEmail: vi.fn() }))
vi.mock('@/lib/notifications', () => ({ sendNotificationEmail: vi.fn(async () => undefined), notifyDeveloper: vi.fn(async () => undefined) }))
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => 'ok' }))
vi.mock('@/lib/safe-egress', () => ({ SsrfBlockedError: class extends Error {}, assertSafeUrlSync: () => {}, safeFetch: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

import { settlegrid, RateLimitedError } from '@settlegrid/mcp'
import { POST as validateKey } from '@/app/api/sdk/validate-key/route'
import { POST as meter } from '@/app/api/sdk/meter/route'
import { POST as meterWithMetadata } from '@/app/api/sdk/meter-with-metadata/route'
import { POST as validateTestKey } from '@/app/api/sdk/test-validate/route'
import { POST as proxy } from '@/app/api/proxy/[slug]/route'
import { GET as detectAnomalies } from '@/app/api/cron/anomaly-detection/route'
import { invocations } from '@/lib/db/schema'
import { detectFraud } from '@/lib/fraud'
import { closeFraudCheck } from '@/lib/fraud-check'
import { safeFetch } from '@/lib/safe-egress'
import { logger } from '@/lib/logger'
import { sendNotificationEmail } from '@/lib/notifications'
import { startPostgres } from '@/test-utils/real-postgres'

const id = (n: number) => `${n}0000000-0000-4000-8000-000000000001`
const [DEV, TOOL, BUYER, KEY_ID] = [1, 2, 3, 4].map(id)
const KEY = 'sg_live_fraud_check_test_key'
let start = new Date('2026-01-05T10:00:00Z').getTime()
let pg: PGlite

const ROWS = `
    TRUNCATE developers, tools, consumers, consumer_tool_balances, api_keys, processed_webhook_events, invocations;
    INSERT INTO developers (id) VALUES ('${DEV}'); INSERT INTO consumers (id, email) VALUES ('${BUYER}', 'buyer@example.com');
    INSERT INTO tools (id, developer_id, slug, pricing_config) VALUES ('${TOOL}', '${DEV}', 'my-tool', '{"defaultCostCents":5}');
    INSERT INTO api_keys (id, consumer_id, tool_id, key_hash) VALUES ('${KEY_ID}', '${BUYER}', '${TOOL}', '${KEY}');
    INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents) VALUES ('${BUYER}', '${TOOL}', 10000);
  `
const TABLES = `
    CREATE TABLE developers (id uuid PRIMARY KEY, slug text, tier text DEFAULT 'free', is_founding_member boolean DEFAULT false, balance_cents integer NOT NULL DEFAULT 0, updated_at timestamptz);
    CREATE TABLE tools (id uuid PRIMARY KEY, developer_id uuid, slug text, name text, category text, proxy_endpoint text, status text DEFAULT 'active', pricing_config jsonb,
      total_invocations integer DEFAULT 0, total_revenue_cents integer DEFAULT 0, verified boolean DEFAULT false, updated_at timestamptz);
    CREATE TABLE consumers (id uuid PRIMARY KEY, email text, global_balance_cents integer NOT NULL DEFAULT 0, academic_granted_at timestamptz);
    CREATE TABLE consumer_tool_balances (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), consumer_id uuid, tool_id uuid,
      balance_cents integer NOT NULL, spending_limit_cents integer, spending_limit_period text, current_period_spend_cents integer NOT NULL DEFAULT 0, period_reset_at timestamptz);
    CREATE TABLE processed_webhook_events (event_id text PRIMARY KEY, source text NOT NULL, event_type text NOT NULL, processed_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE api_keys (id uuid PRIMARY KEY, consumer_id uuid, tool_id uuid, key_hash text, status text DEFAULT 'active', is_test_key boolean DEFAULT false, ip_allowlist jsonb, last_used_at timestamptz, created_at timestamptz DEFAULT now());
    CREATE TABLE invocations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tool_id uuid, consumer_id uuid, api_key_id uuid,
      method text, cost_cents integer, latency_ms integer, status text, session_id text, is_test boolean DEFAULT false,
      referral_code text, is_flagged boolean DEFAULT false, metadata jsonb, created_at timestamptz DEFAULT now());
  `
beforeAll(async () => {
  pg = new PGlite()
  holder.db = drizzle(pg)
  await pg.exec(TABLES)
}, 60_000)
afterAll(() => pg?.close())

beforeEach(async () => {
  start += 7 * 24 * 3600_000 // later than what the server remembers of the last test
  vi.useFakeTimers({ toFake: ['Date'], now: start })
  holder.entries.clear()
  Object.assign(holder, { isStoreDown: false, isStoreSilent: false, sendsTwice: false, late: null, hold: null, stuckResults: 0 })
  vi.mocked(sendNotificationEmail).mockClear()
  await pg.exec(ROWS)
})
afterEach(() => void vi.unstubAllGlobals().useRealTimers())

const post = (path: string, body: unknown) =>
  new NextRequest(`https://settlegrid.ai/api/sdk/${path}`, { method: 'POST', headers: { 'x-api-key': KEY }, body: JSON.stringify(body) })
const checkKey = () => validateKey(post('validate-key', { apiKey: KEY, toolSlug: 'my-tool' }))
const call = { toolSlug: 'my-tool', consumerId: BUYER, toolId: TOOL, keyId: KEY_ID, method: 'search', costCents: 5 }
let checkedAt = 0
/** Charges a call. Checks the key before it if the last time was 5 minutes ago, as the SDK does. */
async function charge(extra = {}) {
  if (Date.now() - checkedAt >= 300_000) {
    checkedAt = Date.now()
    await checkKey()
  }
  return meter(post('meter', { ...call, ...extra }))
}
/** What `work` gives, or nothing after three seconds. */
const inTime = <T>(work: Promise<T>) => Promise.race([work, new Promise<undefined>((done) => setTimeout(done, 3_000))])
/** `count` charges, one every `seconds`. Gives the number of answers with each status, and the last answer. */
async function calls(count: number, seconds: number, costCents = 5) {
  const statuses: Record<number, number> = {}
  let last: unknown
  for (let i = 0; i < count; i++) {
    const response = await charge({ costCents })
    statuses[response.status] = (statuses[response.status] ?? 0) + 1
    last = await response.json()
    vi.setSystemTime(Date.now() + seconds * 1000)
  }
  return { statuses, last }
}
/** Scores `count` calls as the meter route does, one every `seconds`, without charging them. Gives the highest score. */
async function scored(count: number, seconds: number, { costCents = 5, consumerId = BUYER, tier = 'free' } = {}) {
  let highest = 0
  for (let i = 0; i < count; i++) {
    const { riskScore } = await detectFraud({ consumerId, toolId: TOOL, costCents, ip: '203.0.113.9', plan: { tier } })
    highest = Math.max(highest, riskScore)
    vi.setSystemTime(Date.now() + seconds * 1000)
  }
  return highest
}
/** As many calls as the free plan's limit of 200 a minute can let through in 60 seconds, for more than $50. An equal one after them scores above 95. Without Redis, it has to cost more than $10 for that. */
const wholeMinute = (costCents = 20) => scored(400, 0.02, { costCents })
async function books() {
  return (await pg.query(`SELECT b.balance_cents AS buyer, d.balance_cents AS developer, i.* FROM consumer_tool_balances b, developers d,
    (SELECT count(*)::int AS calls, (count(*) FILTER (WHERE is_flagged))::int AS flagged FROM invocations) i`)).rows[0]
}
/** After so many more seconds each, the key check answers with this status. */
async function expectKeyChecks(...steps: [seconds: number, status: number][]) {
  for (const [seconds, status] of steps) {
    vi.setSystemTime(Date.now() + seconds * 1000)
    expect((await checkKey()).status).toBe(status)
  }
}
const emails = () => vi.mocked(sendNotificationEmail).mock.calls.length

describe('the fraud check on the SDK path', () => {
  it('leaves a buyer alone who makes a call every 10 seconds, however long that goes on', async () => {
    expect((await calls(520, 10)).statuses).toEqual({ 200: 520 })
    expect(await books()).toEqual({ buyer: 10000 - 520 * 5, developer: 520 * 5, calls: 520, flagged: 0 })
    expect([(await checkKey()).status, emails()]).toEqual([200, 0])
  }, 60_000)

  it('charges and flags the calls of a burst, and refuses the key check for the next minute', async () => {
    const { statuses, last } = await calls(450, 0.1, 20)
    expect(statuses).toEqual({ 200: 450 })
    expect(last).toMatchObject({ success: true, isFlagged: true, rateLimited: true })
    expect(await books()).toEqual({ buyer: 10000 - 450 * 20, developer: 450 * 20, calls: 450, flagged: 200 })

    const refused = await checkKey()
    expect([refused.status, (await refused.json()).code]).toEqual([429, 'FRAUD_DETECTED'])
    await expectKeyChecks([61, 200])
  }, 20_000)

  it('lets a buyer use the whole plan, also on a server that is busy with other buyers', async () => {
    // An hour with 200 calls a minute of this buyer and 2,000 of others
    let highest = 0
    for (let i = 0; i < 60 * 200; i++) {
      highest = Math.max(highest, await scored(1, 0.3))
      for (let other = 1; other <= 10; other++) await scored(1, 0, { consumerId: `other-${other}` })
    }
    expect(highest).toBe(65) // the same price within 2 seconds, and more than $50 in the hour
    expect((await calls(5, 0.3)).statuses).toEqual({ 200: 5 })
    expect([(await checkKey()).status, emails()]).toEqual([200, 0])
  }, 20_000)

  it('lets through the most calls that the sliding window of the plan allows in a minute', async () => {
    expect(await scored(394, 0.15, { costCents: 20 })).toBe(80)
    expect((await calls(5, 0.15, 20)).statuses).toEqual({ 200: 5 })
    expect([(await checkKey()).status, emails()]).toEqual([200, 0])
  })

  it('does not take a buyer who is over the plan for a fraudster', async () => {
    // An hour with 300 calls a minute, on a plan of 200
    expect(await scored(60 * 300, 0.2)).toBe(80) // elevated, the same price within 2 seconds, and more than $50
    expect((await charge()).status).toBe(200)
    expect([(await checkKey()).status, emails()]).toEqual([200, 0])
  }, 20_000)

  it('does not count calls to a tool on a larger plan', async () => {
    await scored(2000, 0.01, { tier: 'enterprise', costCents: 1 })
    expect((await charge()).status).toBe(200)
    expect(await books()).toMatchObject({ calls: 1, flagged: 0 })
  })

  it('keeps only the latest refusals of a buyer who is refused again and again', async () => {
    const refusals = () => (holder.entries.get(`fraud:refused:${BUYER}`)!.value as Map<number, number>).size
    const ended = Date.now() - 1
    for (let window = 0; window < 12; window++) {
      await wholeMinute()
      await calls(3, 0.1, 20)
      await expectKeyChecks([59, 429])
    }
    expect(refusals()).toBeLessThanOrEqual(2 * 3)
    expect(Math.min(...(holder.entries.get(`fraud:refused:${BUYER}`)!.value as Map<number, number>).keys())).toBeGreaterThan(ended)
    await expectKeyChecks([2, 200])
  }, 20_000)

  it.each([
    ['calls that the buyer cannot pay', { costCents: 9_000_000 }, 402, 0],
    ['one call that is sent again and again', { idempotencyKey: 'the-same-call-0001' }, 200, 1],
  ])('does not count %s against the buyer', async (_name, extra, status, charged) => {
    for (let i = 0; i < 450; i++) expect((await charge(extra)).status).toBe(status)
    expect((await charge()).status).toBe(200)
    expect(await books()).toEqual({ buyer: 10000 - (charged + 1) * 5, developer: (charged + 1) * 5, calls: charged + 1, flagged: 0 })
    expect([(await checkKey()).status, emails()]).toEqual([200, 0])
  })

  it('does not count unpaid calls through the proxy against the buyer', async () => {
    const [proxied, proxyKey] = [id(5), 'sg_live_key_for_the_proxied_tool']
    await pg.exec(`INSERT INTO tools (id, developer_id, slug, name, proxy_endpoint, pricing_config) VALUES ('${proxied}', '${DEV}', 'proxied', 'Proxied', 'https://tool.example', '{"defaultCostCents":60}');
      INSERT INTO api_keys (id, consumer_id, tool_id, key_hash) VALUES ('${id(6)}', '${BUYER}', '${proxied}', '${proxyKey}')`)
    for (let i = 0; i < 110; i++) {
      const request = new NextRequest('https://settlegrid.ai/api/proxy/proxied', { method: 'POST', headers: { 'x-api-key': proxyKey }, body: '{}' })
      expect((await proxy(request, { params: Promise.resolve({ slug: 'proxied' }) })).status).toBe(402)
    }
    expect(safeFetch).not.toHaveBeenCalled()
    expect((await charge()).status).toBe(200)
    expect([await books(), (await checkKey()).status]).toEqual([{ buyer: 9995, developer: 5, calls: 1, flagged: 0 }, 200])
  })

  it('sends the buyer one warning a day', async () => {
    for (const [hours, warnings] of [[0, 1], [3, 1], [25, 2]]) {
      vi.setSystemTime(start + hours * 3600_000)
      await wholeMinute()
      await calls(5, 0.1, 20)
      expect(emails()).toBe(warnings)
    }
    expect(emails()).toBe(2)
  }, 20_000)

  it('sends the warning also if the answer to its claim is lost', async () => {
    await wholeMinute()
    const before = emails()
    holder.sendsTwice = true
    await calls(5, 0.1, 20)
    expect([before, emails()]).toEqual([0, 1])
  }, 20_000)

  it.each([['fails first and then works', true], ['works first and then fails', false]])('sends the buyer one warning a day if its store %s', async (_name, failsFirst) => {
    for (const isStoreDown of [failsFirst, !failsFirst]) {
      holder.isStoreDown = isStoreDown
      await wholeMinute(1100)
      await calls(3, 0.1, 1100)
      expect(emails()).toBe(1)
      vi.setSystemTime(Date.now() + 3600_000)
    }
  }, 20_000)

  const theCall = { idempotencyKey: 'the-same-call-0001', costCents: 5000 }
  const runJob = () => detectAnomalies(new NextRequest('https://settlegrid.ai/api/cron/anomaly-detection'))
  const twoMinutesPass = () => pg.exec(`UPDATE invocations SET created_at = created_at - interval '2 minutes'`)
  const openChecks = async () => (await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM invocations WHERE metadata #> '{settlegrid,fraudCheck}' IS NOT NULL`)).rows

  /** The charge is stored, and the result of its check never is: as if the server stopped there. */
  async function chargeAndStop(extra = {}, stuckResults = 1) {
    holder.stuckResults = stuckResults
    expect((await charge(extra)).status).toBe(200)
  }
  const refuseUpdates = (which = '') =>
    pg.exec(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'connection lost'; END $$;
      CREATE TRIGGER refuse BEFORE UPDATE ON invocations FOR EACH ROW ${which} EXECUTE FUNCTION refuse();`)
  it.each([
    ['the server stops right after the charge', chargeAndStop],
    ['the result cannot be stored', (extra: object) => refuseUpdates().then(() => chargeAndStop(extra, 0)).then(() => pg.exec('DROP FUNCTION refuse CASCADE'))],
  ])('if %s, the scheduled job checks the call as of then, and no money moves again', async (_name, cutOff) => {
    await calls(50, 0.5)
    await cutOff(theCall)
    await vi.waitFor(() => expect(emails()).toBe(1))
    vi.mocked(sendNotificationEmail).mockClear()
    const counted = holder.entries.get(`fraud:rate:${BUYER}:200`)?.value
    const charged = { buyer: 10000 - 50 * 5 - 5000, developer: 50 * 5 + 5000, calls: 51 }
    expect([await books(), await openChecks()]).toEqual([{ ...charged, flagged: 0 }, [{ n: 1 }]])
    await twoMinutesPass()
    vi.setSystemTime(Date.now() + 25 * 3600_000)
    expect((await charge(theCall)).status).toBe(200)
    for (let i = 0; i < 2; i++) expect((await runJob()).status).toBe(200)
    expect([await books(), await openChecks(), emails()]).toEqual([{ ...charged, flagged: 1 }, [{ n: 0 }], 1])
    expect([holder.entries.get(`fraud:rate:${BUYER}:200`)?.value, (await checkKey()).status]).toEqual([counted, 200])
  })

  it('does not flag an ordinary call whose check was cut off, and leaves one alone that may still be at work', async () => {
    await chargeAndStop()
    await runJob()
    expect(await openChecks()).toEqual([{ n: 1 }])
    await twoMinutesPass()
    await runJob()
    expect([await openChecks(), await books(), emails()]).toEqual([[{ n: 0 }], expect.objectContaining({ calls: 1, flagged: 0 }), 0])
  })

  const open = '{"fraudCheck":{"keyLastUsedAt":null}}'
  const add = (count: number, { notes = '{}', metadata = '', cost = 5, test = false, buyer = BUYER, tool = TOOL, ago = '72 hours 1 second' }) =>
    pg.exec(`INSERT INTO invocations (id, tool_id, consumer_id, api_key_id, method, cost_cents, is_test, metadata, created_at)
      SELECT id, '${tool}', '${buyer}', '${KEY_ID}', 'search', ${cost}, ${test}, ${metadata ? `'${metadata}'` : `jsonb_build_object('settlegrid', jsonb_build_object('id', id) || '${notes}')`}, now() - interval '${ago}' FROM (SELECT gen_random_uuid() AS id FROM generate_series(1, ${count})) AS made`)

  it('gets to every open check, however old, also past a batch of them that fails and one that gets no answer', async () => {
    await add(101, { cost: 7, ago: '40 days', notes: open })
    await add(101, { cost: 6, ago: '8 days', notes: open })
    await refuseUpdates('WHEN (OLD.cost_cents = 7)')
    await runJob()
    await vi.waitFor(async () => expect(await openChecks()).toEqual([{ n: 101 }]), 10_000)
    await pg.exec('DROP FUNCTION refuse CASCADE')
    holder.stuckResults = 1
    expect((await inTime(runJob()))?.status).toBe(200)
    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith('cron.anomaly.fraud_checks_done', { done: 100 }), 10_000)
    expect(await openChecks()).toEqual([{ n: 1 }])
    await runJob()
    await vi.waitFor(async () => expect(await openChecks()).toEqual([{ n: 0 }]), 10_000)
  }, 30_000)

  it('gets to a later check in one of the next runs if older ones fail each time and take up the whole minute', async () => {
    await add(5, { cost: 7, ago: '40 days', notes: open })
    await add(1, { notes: open })
    await refuseUpdates('WHEN (OLD.cost_cents = 7)') // nothing at all can be stored about these
    const now = performance.now.bind(performance)
    const failures = () => vi.mocked(logger.error).mock.calls.filter(([what]) => what === 'fraud.open_check_failed').length
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + 25_000 * failures())
    // A run gets to three of them.
    for (let run = 0; run < 40 && (await openChecks())[0].n > 5; run++) await runJob()
    expect(await openChecks()).toEqual([{ n: 5 }])
    clock.mockRestore()
    await pg.exec('DROP FUNCTION refuse CASCADE')
  })

  it.each([
    ["the buyer's paid calls just before", 1, {}],
    ['calls that cost more together than an integer can hold', 1, { cost: 2_000_000_000 }],
    ['calls through the proxy', 0, { metadata: '{"proxy":true}' }],
    ['free calls', 0, { cost: 0 }],
    ['test calls', 0, { test: true }],
    ["another buyer's calls", 0, { buyer: id(7) }],
    ['later calls', 0, { ago: '71 hours' }],
  ])('a late check of a high charge with a key that was new then: %s flag it %i times', async (_name, flagged, other) => {
    await pg.exec(`UPDATE api_keys SET created_at = now() - interval '73 hours'`)
    await add(45, other)
    await add(1, { cost: 2000, ago: '72 hours', notes: open })
    await runJob()
    expect([await openChecks(), await books()]).toMatchObject([[{ n: 0 }], { calls: 46, flagged }])
    expect([...holder.entries.keys()].filter((key) => !key.startsWith('fraud:warned:'))).toEqual([]) // counted nothing
  })

  const at = (tier: string, isFounder = false) => `INSERT INTO developers (id, tier, is_founding_member) VALUES ('${id(8)}', '${tier}', ${isFounder}); INSERT INTO tools (id, developer_id) VALUES ('${id(9)}', '${id(8)}')`
  it.each([
    ['239 calls to a tool on the same plan', 239, '1 second', at('free'), 0, 0],
    ['240 calls to a tool on the same plan', 240, '1 second', at('free'), 1, 0],
    ['240 calls to a tool on another plan with the same limit', 240, '1 second', at('standard'), 1, 0],
    ['240 calls to a tool on a larger plan', 240, '1 second', at('builder'), 0, 0],
    ['240 calls to a tool of a founding member', 240, '1 second', at('free', true), 0, 0],
    ['24,399 calls in the hour', 24_399, '50 minutes', at('free'), 1, 0],
    ['24,400 calls in the hour', 24_400, '50 minutes', at('free'), 1, 1],
    ['24,400 calls in the hour on a larger plan', 24_400, '50 minutes', at('builder'), 1, 0],
  ])('a late check counts calls by the limit of the plan: %s', async (_name, count, before, other, flagged, warnings) => {
    await pg.exec(`UPDATE api_keys SET created_at = now() - interval '73 hours'; ${other}`)
    await add(count, { cost: 1, tool: id(9), ago: `72 hours ${before}` })
    await add(1, { cost: 2000, ago: '72 hours', notes: open })
    await runJob()
    expect([await openChecks(), (await pg.query(`SELECT count(*)::int AS flagged FROM invocations WHERE is_flagged`)).rows]).toEqual([[{ n: 0 }], [{ flagged }]])
    await vi.waitFor(() => expect(emails()).toBe(warnings))
  })

  it('ignores such notes in calls from before the release, when a caller could store any metadata', async () => {
    const notes = { fraudCheck: { keyLastUsedAt: null }, refusedUntil: Date.now() + 3600_000 }
    await pg.exec(`UPDATE api_keys SET created_at = now() - interval '73 hours'`)
    await add(45, {})
    for (const settlegrid of [notes, { ...notes, id: BUYER }, 'x']) {
      for (const ago of ['0 seconds', '72 hours']) await add(1, { cost: 2000, ago, metadata: JSON.stringify({ settlegrid, settlegridFraudCheck: {}, proxy: true }) })
    }
    expect((await checkKey()).status).toBe(200)
    await runJob()
    expect([await openChecks(), await books(), emails()]).toEqual([[{ n: 4 }], expect.objectContaining({ calls: 51, flagged: 0 }), 0])
  })

  it('does its other work also if the open checks cannot be read', async () => {
    await charge()
    vi.mocked(logger.error).mockClear()
    await pg.exec('ALTER TABLE invocations RENAME COLUMN metadata TO hidden')
    const reply = await runJob()
    await pg.exec('ALTER TABLE invocations RENAME COLUMN hidden TO metadata')
    expect(await reply.json()).toMatchObject({ toolsChecked: 1 })
    expect(logger.error).toHaveBeenCalledWith('after_reply.failed', { what: 'cron.anomaly.open_fraud_checks' }, expect.any(Error))
  })

  it('tells the caller that the key checks are refused also while the result cannot be stored, and again for a repeat', async () => {
    await wholeMinute()
    holder.stuckResults = 2
    for (let i = 0; i < 2; i++) expect(await (await charge(theCall)).json()).toMatchObject({ success: true, rateLimited: true })
    expect(await openChecks()).toEqual([{ n: 1 }])
    expect((await checkKey()).status).toBe(429)
  })

  it('tells the caller to check the key again if neither Redis nor the database stores the refusal in time', async () => {
    holder.isStoreDown = true
    await wholeMinute(1100)
    holder.stuckResults = 1
    expect(await (await inTime(charge({ costCents: 1100 })))?.json()).toMatchObject({ success: true, rateLimited: true })
  })

  it('refuses the key check for a minute from when the score is ready, also if that takes long and only the database stores it', async () => {
    holder.isStoreDown = true
    await scored(24_400, 0, { costCents: 5000 }) // also more than in a whole hour, which still counts when the store is slow
    holder.isStoreSilent = true
    const answer = charge(theCall)
    await vi.waitFor(async () => expect(await books()).toMatchObject({ calls: 1 }), 3_000)
    vi.setSystemTime(Date.now() + 40_000)
    expect(await (await answer).json()).toMatchObject({ rateLimited: true })
    await expectKeyChecks([59, 429], [2, 200])
  })

  it('ends a refusal when it was to end, also if Redis gets it later than the database, or after a newer one', async () => {
    await wholeMinute()
    holder.late = []
    for (const seconds of [30, 20]) {
      await charge()
      expect(await (await charge()).json()).toMatchObject({ rateLimited: true })
      vi.setSystemTime(Date.now() + seconds * 1000)
    }
    const late = holder.late
    holder.late = null
    late.reverse().forEach((write) => write())
    await pg.exec('UPDATE invocations SET metadata = NULL') // only Redis says so now
    await expectKeyChecks([39, 429], [2, 200])
  })

  it("doesn't trust notes about a call that its caller sends, so its paid calls count in a late check", async () => {
    const metadata = { mine: 1, proxy: true, settlegrid: { id: BUYER, fraudCheck: {}, refusedUntil: Date.now() + 60_000 } }
    const send = async (costCents: number) => (await meterWithMetadata(post('meter-with-metadata', { toolSlug: 'my-tool', consumerId: BUYER, toolId: TOOL, keyId: KEY_ID, method: 'search', costCents, metadata }))).status
    await checkKey()
    for (let i = 0; i < 45; i++) expect(await send(i ? 5 : 0)).toBe(200)
    const { rows } = await pg.query(`SELECT cost_cents, count(*)::int AS n FROM invocations WHERE metadata = '{"mine":1,"proxy":true}' || jsonb_build_object('settlegrid', jsonb_build_object('id', id)) GROUP BY 1`)
    expect(rows).toEqual([{ cost_cents: 5, n: 44 }]) // and the free call has no notes that count
    expect((await checkKey()).status).toBe(200)
    await chargeAndStop({ costCents: 2000 })
    await twoMinutesPass()
    await runJob()
    expect(await books()).toMatchObject({ calls: 46, flagged: 1 })
  })

  it('tells the caller again, when a charge is repeated, that the key checks are refused', async () => {
    await wholeMinute()
    const answer = async () => (await charge(theCall)).json()
    const first = await answer()
    expect(first).toMatchObject({ isFlagged: true, rateLimited: true })
    const before = await books()
    expect([await answer(), await books(), holder.entries.get(`fraud:rate:${BUYER}:200`)?.value]).toEqual([first, before, 401])
    vi.setSystemTime(Date.now() + 61_000)
    expect(await answer()).toEqual(first) // the key has not passed a check since
    expect((await checkKey()).status).toBe(200)
    expect(await answer()).not.toHaveProperty('rateLimited')
  })

  it.each(['isStoreDown', 'isStoreSilent'] as const)('charges a burst and refuses the key check for a minute also with %s, and when the store works again', async (outage) => {
    holder.isStoreDown = true
    await wholeMinute(1100)
    Object.assign(holder, { isStoreDown: false, [outage]: true })
    for (let i = 0; i < 2; i++) expect(await (await inTime(charge({ costCents: 1100 })))?.json()).toMatchObject({ success: true, isFlagged: true, rateLimited: true })
    expect(await books()).toMatchObject({ buyer: 10000 - 2 * 1100, developer: 2 * 1100, calls: 2 })
    expect((await inTime(checkKey()))?.status).toBe(429)
    Object.assign(holder, { isStoreDown: false, isStoreSilent: false })
    await expectKeyChecks([0, 429], [61, 200])
  }, 20_000)

  it.each([
    ['a new SDK instance refuses such a buyer', false, 1, false],
    ['one that has saved the key check refuses such a buyer after one more charged call', true, 2, false],
    ['while Redis fails, one that has saved the key check refuses such a buyer after one more charged call', true, 2, true],
  ])('%s before the tool runs, and no money moves', async (_name, isReused, runs, isStoreDown) => {
    Object.assign(holder, { isStoreDown })
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const path = url.split('/api/sdk/')[1]
      return path === 'validate-key' ? checkKey() : path === 'meter' ? meter(new NextRequest(url, init as never)) : new Response('{}')
    })
    const tool = vi.fn(async () => 'result')
    const wrap = () => settlegrid.init({ toolSlug: 'my-tool', pricing: { defaultCostCents: 1100 } }).wrap(tool)
    const saved = wrap()
    const call = () => (isReused ? saved : wrap())({}, { headers: { 'x-api-key': KEY } })
    expect(await call()).toBe('result')
    await wholeMinute(1100)
    await calls(3, 0.1, 1100)
    if (isReused) expect(await call()).toBe('result')
    const before = await books()
    await expect(call()).rejects.toBeInstanceOf(RateLimitedError)
    expect(tool).toHaveBeenCalledTimes(runs)
    expect(await books()).toEqual(before)
  })
})

describe('a paid charge needs a key that passed a check', () => {
  const routes = { meter, 'meter-with-metadata': meterWithMetadata }
  type Path = keyof typeof routes
  const eachRoute = it.each(Object.keys(routes) as Path[])
  const [OTHER_TOOL, OTHER_KEY_ID, OTHER_KEY] = [id(5), id(6), 'sg_live_another_key_of_the_buyer']
  const other = { toolId: OTHER_TOOL, keyId: OTHER_KEY_ID }
  /** Sends a charge, whatever the state of the key. Gives the status and the code or the hint. */
  async function send(path: Path, extra = {}, key = KEY) {
    const response = await routes[path](new NextRequest(`https://settlegrid.ai/api/sdk/${path}`, { method: 'POST', headers: { 'x-api-key': key }, body: JSON.stringify({ ...call, ...extra }) }))
    const { code, rateLimited } = await response.json()
    return [response.status, code ?? !!rateLimited]
  }
  const pass = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000)
  const lastCheck = async () => (await pg.query<{ at: Date }>(`SELECT processed_at AS at FROM processed_webhook_events WHERE event_id = 'key-check:${KEY_ID}'`)).rows[0]?.at.getTime()
  const lastUse = async () => (await pg.query<{ at: Date | null }>(`SELECT last_used_at AS at FROM api_keys WHERE id = '${KEY_ID}'`)).rows[0].at?.getTime()
  const untouched = { buyer: 10000, developer: 0, calls: 0, flagged: 0 }
  /** Adds a second tool with a key and credit of the same buyer. */
  const addOther = () => pg.exec(`INSERT INTO tools (id, developer_id, slug, proxy_endpoint, pricing_config) VALUES ('${OTHER_TOOL}', '${DEV}', 'other', NULL, '{"defaultCostCents":5}');
    INSERT INTO api_keys (id, consumer_id, tool_id, key_hash, last_used_at) VALUES ('${OTHER_KEY_ID}', '${BUYER}', '${OTHER_TOOL}', '${OTHER_KEY}', to_timestamp(${Date.now() / 1000}));
    INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents) VALUES ('${BUYER}', '${OTHER_TOOL}', 10000);`)
  /** The key passes a check, and then the buyer's key checks are refused, for a call that was stored so many seconds ago. */
  async function refuseBuyer(buyer = BUYER, ago = 0) {
    expect((await checkKey()).status).toBe(200)
    pass(1)
    const callId = randomUUID()
    await pg.exec(`INSERT INTO invocations (id, tool_id, consumer_id, api_key_id, method, cost_cents, metadata, created_at)
      VALUES ('${callId}', '${TOOL}', '${buyer}', '${KEY_ID}', 'search', 5, '{"settlegrid":{"id":"${callId}","fraudCheck":{}}}', to_timestamp(${Date.now() / 1000 - ago}))`)
    await closeFraudCheck({ ...call, id: callId, consumerId: buyer, developerId: DEV }, { flagged: true, riskScore: 96, reasons: [], signals: [] }, Date.now() + 60_000)
  }
  const taken = async () => (await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM invocations WHERE metadata #> '{settlegrid,refusedUntil}' IS NULL`)).rows[0].n

  eachRoute('/sdk/%s refuses it for a key that never passed one, and moves no money', async (path) => {
    expect(await send(path)).toEqual([403, 'KEY_CHECK_REQUIRED'])
    expect(await books()).toEqual(untouched)
    expect(await send(path, { costCents: 0 })).toEqual([200, false]) // a free call is only recorded
    await checkKey()
    expect(await send(path)).toEqual([200, false])
  })

  eachRoute('/sdk/%s takes it for an hour after a check, and asks for a new one from half an hour on', async (path) => {
    await checkKey()
    const answers = []
    for (const seconds of [1800, 1, 1799, 1]) {
      pass(seconds)
      answers.push(await send(path))
    }
    expect(answers).toEqual([[200, false], [200, true], [200, true], [403, 'KEY_CHECK_REQUIRED']])
    expect(await books()).toMatchObject({ buyer: 10000 - 3 * 5, calls: 3 })
  })

  eachRoute('/sdk/%s takes 50 in an hour after a refusal, over all keys of the buyer, until a check is passed', async (path) => {
    await addOther()
    await refuseBuyer()
    for (let i = 0; i < 25; i++) {
      expect(await send('meter', { idempotencyKey: `call-number-${i}` })).toEqual([200, true])
      expect(await send('meter-with-metadata', other, OTHER_KEY)).toEqual([200, true])
      pass(1)
    }
    expect(await send(path)).toEqual([429, 'FRAUD_DETECTED'])
    expect(await send(path, other, OTHER_KEY)).toEqual([429, 'FRAUD_DETECTED'])
    expect(await taken()).toBe(50)
    expect(await send('meter', { idempotencyKey: 'call-number-0' })).toEqual([200, true]) // a repeat of one that was made
    expect(await taken()).toBe(50)
    await expectKeyChecks([0, 429])
    expect(await send(path)).toEqual([429, 'FRAUD_DETECTED'])
    await expectKeyChecks([60, 200])
    expect(await send(path)).toEqual([200, false])
    expect(await send(path, other, OTHER_KEY)).toEqual([429, 'FRAUD_DETECTED']) // that key passed none
  }, 20_000)

  eachRoute('/sdk/%s takes the 50 after a refusal that the version before this one has stored, only with its call, until the next check', async (path) => {
    await addOther()
    const calledAt = Date.now() // the keys were last used then
    await pg.exec(`UPDATE api_keys SET last_used_at = to_timestamp(${calledAt / 1000});
      INSERT INTO invocations (tool_id, consumer_id, api_key_id, method, cost_cents, is_flagged) VALUES ('${TOOL}', '${BUYER}', '${KEY_ID}', 'search', 1100, true);
      UPDATE invocations SET metadata = jsonb_build_object('settlegrid', jsonb_build_object('id', id, 'refusedUntil', ${calledAt + 1000 + 60_000}))`)
    pass(2)
    expect((await pg.query('SELECT 1 FROM processed_webhook_events')).rows).toEqual([])
    for (let i = 0; i < 20; i++) expect([await send('meter'), await send('meter-with-metadata', other, OTHER_KEY)]).toEqual([[200, true], [200, true]])
    await expectKeyChecks([0, 429])
    pass(600) // the refusal has ended, and no key has passed a check
    for (let i = 0; i < 10; i++) expect(await send(path)).toEqual([200, true])
    for (const [to, key] of [[{}, KEY], [other, OTHER_KEY]] as const) for (const one of ['meter', 'meter-with-metadata'] as const) expect(await send(one, to, key)).toEqual([429, 'FRAUD_DETECTED'])
    expect((await pg.query('SELECT sum(balance_cents)::int AS buyer, (SELECT balance_cents FROM developers) AS developer FROM consumer_tool_balances')).rows).toEqual([{ buyer: 20000 - 50 * 5, developer: 50 * 5 }])
    await expectKeyChecks([0, 200])
    expect(await send(path)).toEqual([200, false])
  })

  it('counts only the charges of the last hour after a refusal', async () => {
    await refuseBuyer()
    for (let i = 0; i < 50; i++) expect((await send('meter-with-metadata'))[0]).toBe(200)
    pass(3598)
    expect(await send('meter-with-metadata')).toEqual([429, 'FRAUD_DETECTED'])
    await pg.exec(`UPDATE processed_webhook_events SET processed_at = to_timestamp(${start / 1000} + CASE WHEN event_id LIKE 'key-check:%' THEN 10 ELSE 80 END)`) // as if the check was just before a refusal
    pass(3)
    expect(await send('meter-with-metadata')).toEqual([200, true])
  })

  it("ignores the refusal of another buyer, one from before the key's last check, and a note that a caller sends", async () => {
    await refuseBuyer(id(7))
    expect(await send('meter')).toEqual([200, false])
    await refuseBuyer()
    await expectKeyChecks([60, 200])
    expect(await send('meter')).toEqual([200, false])
    const metadata = { settlegrid: { id: BUYER, refusedUntil: Date.now() + 3600_000, afterRefusal: Date.now() } }
    expect([await send('meter-with-metadata', { metadata }), await send('meter-with-metadata', { costCents: 0, metadata }), await send('meter')]).toEqual([[200, false], [200, false], [200, false]])
  })

  it('counts a refusal from when it was decided, however long ago its call was stored', async () => {
    await refuseBuyer(BUYER, 3 * 3600)
    for (let i = 0; i < 50; i++) expect(await send('meter')).toEqual([200, true])
    expect(await send('meter')).toEqual([429, 'FRAUD_DETECTED'])
  })

  eachRoute('/sdk/%s limits the charges if a fraud check since the key check has no result after 5 seconds, and not before', async (path) => {
    await checkKey()
    pass(1)
    await pg.exec(`INSERT INTO invocations (tool_id, consumer_id, api_key_id, method, cost_cents) VALUES ('${TOOL}', '${BUYER}', '${KEY_ID}', 'search', 5);
      UPDATE invocations SET metadata = jsonb_build_object('settlegrid', jsonb_build_object('id', id, 'fraudCheck', '{}'::jsonb))`)
    pass(4)
    expect(await send(path)).toEqual([200, false])
    pass(1)
    for (let i = 0; i < 50; i++) expect(await send(path)).toEqual([200, true])
    expect(await send(path)).toEqual([429, 'FRAUD_DETECTED'])
    await expectKeyChecks([54, 200]) // a minute after the call: until then, its check could still be at work
    expect(await send(path)).toEqual([429, 'FRAUD_DETECTED'])
    await expectKeyChecks([2, 200])
    expect(await send(path)).toEqual([200, false])
  })

  eachRoute('/sdk/%s takes no more than the 50 if the fraud check is closed while it looks', async (path) => {
    await checkKey()
    pass(1)
    await pg.exec(`INSERT INTO invocations (tool_id, consumer_id, api_key_id, method, cost_cents) VALUES ('${TOOL}', '${BUYER}', '${KEY_ID}', 'search', 1100);
      UPDATE invocations SET metadata = jsonb_build_object('settlegrid', jsonb_build_object('id', id, 'fraudCheck', '{}'::jsonb))`)
    pass(5)
    for (let i = 0; i < 50; i++) expect(await send(path)).toEqual([200, true])
    // What closeFraudCheck stores, committed between two statements of the charge: each statement sees what is committed before it.
    const until = Date.now() + 60_000
    const close = vi.fn((tx: Pick<PGlite, 'exec'>) => tx.exec(`UPDATE invocations SET is_flagged = true, metadata = jsonb_build_object('settlegrid', jsonb_build_object('id', id, 'refusedUntil', ${until})) WHERE cost_cents = 1100;
      INSERT INTO processed_webhook_events (event_id, source, event_type, processed_at) VALUES ('key-checks-refused:${BUYER}', 'settlegrid', 'sdk.key_check', to_timestamp(${until / 1000}))`))
    const begin = pg.transaction.bind(pg)
    vi.spyOn(pg, 'transaction').mockImplementationOnce((work) => begin((tx) => {
      const query: typeof tx.query = async (text, ...rest) => {
        const answer = await tx.query(text, ...rest)
        if (/^select.*processed_webhook_events/i.test(text) && close.mock.calls.length === 0) await close(tx)
        return answer as never
      }
      return work(new Proxy(tx, { get: (_tx, name) => (name === 'query' ? query : Reflect.get(tx, name, tx)) }))
    }))
    expect(await send(path)).toEqual([429, 'FRAUD_DETECTED'])
    expect([close.mock.calls.length, await send(path)]).toEqual([1, [429, 'FRAUD_DETECTED']])
    expect(await books()).toMatchObject({ buyer: 10000 - 50 * 5, developer: 50 * 5, calls: 1 + 50 })
  })

  it('takes exactly 50 of 120 charges that come at the same time, at eight tools and through both routes, on a PostgreSQL server', async () => {
    vi.useRealTimers()
    const server = await startPostgres()
    const pglite = holder.db
    onTestFinished(async () => { holder.db = pglite; await server.stop() })
    const keys = Array.from({ length: 8 }, (_, i) => ({ toolId: randomUUID(), keyId: randomUUID(), key: `sg_live_key_of_tool_${i}` }))
    // Storing a charge takes a while, so that others count in the meantime if nothing stops them.
    await server.client.unsafe(`${TABLES} ${ROWS} ${keys.map(({ toolId, keyId, key }) => `INSERT INTO tools (id, developer_id, slug, pricing_config) VALUES ('${toolId}', '${DEV}', '${key}', '{"defaultCostCents":5}');
      INSERT INTO api_keys (id, consumer_id, tool_id, key_hash) VALUES ('${keyId}', '${BUYER}', '${toolId}', '${key}');
      INSERT INTO consumer_tool_balances (consumer_id, tool_id, balance_cents) VALUES ('${BUYER}', '${toolId}', 1000);
      INSERT INTO processed_webhook_events VALUES ('key-check:${keyId}', 'settlegrid', 'sdk.key_check', now() - interval '10 seconds');`).join('')}
      INSERT INTO processed_webhook_events VALUES ('key-checks-refused:${BUYER}', 'settlegrid', 'sdk.key_check', now() + interval '55 seconds');
      CREATE FUNCTION wait() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.02); RETURN NEW; END $$; CREATE TRIGGER wait AFTER INSERT ON invocations FOR EACH ROW EXECUTE FUNCTION wait()`)
    holder.db = drizzleServer(server.client)
    const answers = await Promise.all(Array.from({ length: 120 }, (_, i) => send(i % 2 ? 'meter' : 'meter-with-metadata', keys[(i >> 1) % 8], keys[(i >> 1) % 8].key)))
    const count = (answer: unknown[]) => answers.filter((one) => JSON.stringify(one) === JSON.stringify(answer)).length
    expect([count([200, true]), count([429, 'FRAUD_DETECTED'])]).toEqual([50, 70])
    const [sums] = await server.client`SELECT (SELECT sum(balance_cents)::int FROM consumer_tool_balances WHERE tool_id <> ${TOOL}) AS buyer, (SELECT balance_cents FROM developers) AS developer, (SELECT count(*)::int FROM invocations) AS calls`
    expect(sums).toEqual({ buyer: 8 * 1000 - 50 * 5, developer: 50 * 5, calls: 50 })
  }, 60_000)

  describe('a key check that passes after a refusal is decided and before it is stored', () => {
    const CALL = id(8)
    const addCall = `INSERT INTO invocations (id, tool_id, consumer_id, api_key_id, method, cost_cents, metadata) VALUES ('${CALL}', '${TOOL}', '${BUYER}', '${KEY_ID}', 'search', 1100, '{"settlegrid":{"id":"${CALL}","fraudCheck":{}}}')`
    const refuseUntil = (until: number) => closeFraudCheck({ ...call, id: CALL, developerId: DEV }, { flagged: true, riskScore: 96, reasons: [], signals: [] }, until)
    const expectLimit = async () => {
      for (let i = 0; i < 25; i++) for (const path of ['meter', 'meter-with-metadata'] as const) expect(await send(path)).toEqual([200, true])
      for (const path of ['meter', 'meter-with-metadata'] as const) expect(await send(path)).toEqual([429, 'FRAUD_DETECTED'])
    }

    it.each([['in full', ''], ['only as a note with the call', `WHEN (NEW.event_id LIKE 'key-checks-refused:%')`]])('did not see it: 50 charges are taken until the next check, also if the refusal is stored %s', async (_how, failing) => {
      holder.isStoreDown = true
      await pg.exec(addCall)
      const decidedAt = Date.now()
      pass(4)
      expect((await checkKey()).status).toBe(200)
      if (failing) await pg.exec(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'connection lost'; END $$; CREATE TRIGGER refuse BEFORE INSERT ON processed_webhook_events FOR EACH ROW ${failing} EXECUTE FUNCTION refuse()`)
      onTestFinished(async () => void (await pg.exec('DROP FUNCTION IF EXISTS refuse CASCADE')))
      await refuseUntil(decidedAt + 60_000).catch(() => {})
      await expectLimit()
      await expectKeyChecks([59, 429])
      expect(await send('meter')).toEqual([429, 'FRAUD_DETECTED'])
      await expectKeyChecks([1, 200])
      expect(await send('meter')).toEqual([200, false])
    })

    describe('on a PostgreSQL server, both at the same time', () => {
      let server: Awaited<ReturnType<typeof startPostgres>>
      beforeAll(async () => {
        server = await startPostgres()
        // Storing a refusal or a check waits here while a test holds lock 1.
        await server.client.unsafe(`${TABLES} CREATE FUNCTION wait() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(1); RETURN NEW; END $$;
          CREATE TRIGGER wait BEFORE INSERT ON processed_webhook_events FOR EACH ROW EXECUTE FUNCTION wait()`)
      }, 60_000)
      afterAll(() => server?.stop())

      it.each([['the refusal is being stored: the check waits, and is refused', 'refusal', 429], ['the check is being stored: the refusal waits, and comes after it', 'check', 200]] as const)('%s', async (_what, first, status) => {
        vi.useRealTimers()
        const pglite = holder.db
        holder.db = drizzleServer(server.client)
        holder.isStoreDown = true
        await server.client.unsafe(`${ROWS} ${addCall}`)
        const hold = await server.client.reserve()
        await hold`SELECT pg_advisory_lock(1)`
        const letGo = () => hold`SELECT pg_advisory_unlock_all()`
        onTestFinished(async () => { await letGo(); hold.release(); holder.db = pglite })
        /** Until so many of them wait for a lock. Without the turns, the second one doesn't wait. */
        const waiting = (count: number) => vi.waitFor(async () => expect(await server.client`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`).toHaveLength(count), { timeout: 3_000 })
        const decidedAt = Date.now() - 1
        const work = { refusal: () => refuseUntil(decidedAt + 60_000), check: checkKey }
        const one = work[first]()
        await waiting(1)
        const other = work[first === 'check' ? 'refusal' : 'check']()
        await waiting(2).catch(() => {})
        await letGo()
        const answers = await Promise.all([one, other])
        expect(answers.find((answer) => answer instanceof Response)?.status).toBe(status)
        if (status === 200) await expectLimit()
        else expect(await server.client`SELECT 1 FROM processed_webhook_events WHERE event_id LIKE 'key-check:%'`).toHaveLength(0)
      }, 30_000)
    })
  })

  it('a check that the scheduled job does later flags the call, and refuses nothing', async () => {
    await checkKey()
    await pg.exec(`UPDATE api_keys SET created_at = now() - interval '73 hours'`)
    for (const [count, cents, notes] of [[24_400, 1, {}], [1, 2000, { fraudCheck: { keyLastUsedAt: null } }]] as const) {
      await pg.exec(`INSERT INTO invocations (id, tool_id, consumer_id, api_key_id, method, cost_cents, metadata, created_at)
        SELECT id, '${TOOL}', '${BUYER}', '${KEY_ID}', 'search', ${cents}, jsonb_build_object('settlegrid', jsonb_build_object('id', id) || '${JSON.stringify(notes)}'), now() - interval '72 hours' FROM (SELECT gen_random_uuid() AS id FROM generate_series(1, ${count})) AS made`)
    }
    await detectAnomalies(new NextRequest('https://settlegrid.ai/api/cron/anomaly-detection'))
    expect(await books()).toMatchObject({ flagged: 1 })
    expect([await send('meter'), (await checkKey()).status]).toEqual([[200, false], 200])
  })

  describe('if one of two records that belong together cannot be stored', () => {
    /** The database refuses such a write, as if the connection were lost, until this is undone. */
    const refuse = (table: string, which = 'true') => pg.exec(`CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'connection lost'; END $$;
      CREATE TRIGGER refuse_${randomUUID().slice(0, 8)} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW WHEN (${which}) EXECUTE FUNCTION refuse()`)
    const undo = () => pg.exec('DROP FUNCTION IF EXISTS refuse CASCADE')
    const REFUSAL = ['processed_webhook_events', `NEW.event_id LIKE 'key-checks-refused:%'`]
    const RESULT = ['invocations', `NEW.cost_cents = 1100 AND NEW.metadata #> '{settlegrid,fraudCheck}' IS NULL`]
    const NOTE = ['invocations', `NEW.cost_cents = 1100 AND NEW.metadata #> '{settlegrid,fraudCheck,until}' IS NOT NULL`]
    afterEach(undo)
    const rows = async (what: string) => (await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${what}`)).rows[0].n
    const records = async () => [await rows(`invocations WHERE metadata #> '{settlegrid,fraudCheck}' IS NOT NULL`), await rows(`invocations WHERE cost_cents = 1100 AND (metadata #> '{settlegrid,refusedUntil}' IS NOT NULL OR is_flagged)`), await rows(`processed_webhook_events WHERE event_id = 'key-checks-refused:${BUYER}'`)]

    it.each([
      ['the refusal', [REFUSAL], 0],
      ['the result of the fraud check', [RESULT], 0],
      ['the result, nor a note about the refusal', [RESULT, NOTE], 400],
      ['any of them', [REFUSAL, RESULT, NOTE], 400],
    ] as const)('%s: the check stays open, 50 charges are taken, and the scheduled job stores both, as of then', async (_what, failing, earlier) => {
      await checkKey()
      pass(1)
      // With a note of the refusal, the job needs no earlier calls for it. Without one, it has to find that the call is suspicious.
      await pg.exec(`INSERT INTO invocations (id, tool_id, consumer_id, api_key_id, method, cost_cents, metadata)
        SELECT id, '${TOOL}', '${BUYER}', '${KEY_ID}', 'search', 1100, jsonb_build_object('settlegrid', jsonb_build_object('id', id)) FROM (SELECT gen_random_uuid() AS id FROM generate_series(1, ${earlier})) AS made`)
      await wholeMinute(1100)
      for (const [table, which] of failing) await refuse(table, which)
      expect(await send('meter', { costCents: 1100, idempotencyKey: 'the-call-that-is-refused' })).toEqual([200, true])
      await vi.waitFor(() => expect(vi.mocked(logger.error).mock.calls.some(([, what]) => (what as { what?: string })?.what === 'sdk.close_fraud_check')).toBe(true))
      const isRefusalStored = !(failing as readonly string[][]).includes(REFUSAL)
      expect(await records()).toEqual([1, 0, isRefusalStored ? 1 : 0])
      // A key check meanwhile, with Redis down: whichever record is there refuses it, so it doesn't count as passed.
      if (failing.length < 3) {
        const before = await lastCheck()
        holder.isStoreDown = true
        expect([(await checkKey()).status, await lastCheck()]).toEqual([429, before])
        holder.isStoreDown = false
      }
      // Before the job has done anything. If nothing at all could be stored, that is noticed after 5 seconds.
      if (failing.length === 3) pass(5)
      for (let i = 0; i < 25; i++) for (const path of ['meter', 'meter-with-metadata'] as const) expect(await send(path)).toEqual([200, true])
      const limited = async () => { for (const path of ['meter', 'meter-with-metadata'] as const) expect(await send(path)).toEqual([429, 'FRAUD_DETECTED']) }
      await limited()
      if (failing.length < 3) await expectKeyChecks([0, 429])
      await limited()
      expect(await books()).toMatchObject({ buyer: 10000 - 1100 - 50 * 5, developer: 1100 + 50 * 5 })
      await undo()
      pass(150)
      await detectAnomalies(new NextRequest('https://settlegrid.ai/api/cron/anomaly-detection'))
      expect(await records()).toEqual([0, 1, 1])
      await limited() // no key check has been passed since the call
      await expectKeyChecks([61, 200])
      expect(await send('meter')).toEqual([200, false])
    })

    it('any record of a refusal, for a call that was being checked while the key passed a check: 50 charges are taken', async () => {
      await checkKey()
      await wholeMinute(1100)
      for (const [table, which] of [REFUSAL, RESULT, NOTE]) await refuse(table, which)
      let release = () => {}
      holder.hold = new Promise((done) => { release = done })
      expect(await send('meter', { costCents: 1100 })).toEqual([200, true])
      pass(1)
      expect([(await checkKey()).status, await lastCheck()]).toEqual([200, Date.now()])
      vi.mocked(logger.error).mockClear()
      release()
      await vi.waitFor(() => expect(vi.mocked(logger.error).mock.calls.some(([, what]) => (what as { what?: string })?.what === 'sdk.close_fraud_check')).toBe(true))
      expect(await records()).toEqual([1, 0, 0])
      pass(5)
      for (let i = 0; i < 25; i++) for (const path of ['meter', 'meter-with-metadata'] as const) expect(await send(path)).toEqual([200, true])
      for (const path of ['meter', 'meter-with-metadata'] as const) expect(await send(path)).toEqual([429, 'FRAUD_DETECTED'])
      expect(await books()).toMatchObject({ buyer: 10000 - 1100 - 50 * 5, developer: 1100 + 50 * 5 })
    })

    it.each([
      ['the time of the check', 'processed_webhook_events'],
      ['the time of the use', 'api_keys'],
    ])('%s: the key check fails, neither is, and no charge is taken', async (_what, table) => {
      await refuse(table)
      expect((await checkKey()).status).toBe(500)
      expect([await lastUse(), await lastCheck()]).toEqual([undefined, undefined])
      await undo()
      for (const path of ['meter', 'meter-with-metadata'] as const) expect(await send(path)).toEqual([403, 'KEY_CHECK_REQUIRED'])
      expect(await books()).toEqual(untouched)
      await checkKey()
      expect([await lastUse(), await lastCheck(), await send('meter')]).toEqual([start, start, [200, false]])
    })
  })

  it('a repeat of a charge, sent since its answer was lost, is told to check the key again too, and moves no money', async () => {
    const answers = []
    await checkKey()
    for (const [seconds, idempotencyKey] of [[1799, 'call-number-1'], [0, 'call-number-1'], [2, 'call-number-2'], [0, 'call-number-2'], [1, 'call-number-2'], [1799, 'call-number-2']] as const) {
      pass(seconds)
      answers.push([await send('meter', { idempotencyKey }), (await books() as { calls: number }).calls])
    }
    expect(answers).toEqual([[[200, false], 1], [[200, false], 1], [[200, true], 2], [[200, true], 2], [[200, true], 2], [[200, true], 2]])
    expect(await books()).toMatchObject({ buyer: 10000 - 2 * 5, developer: 2 * 5 })
  })

  describe('only the key check counts as one', () => {
    const KEY_OF_BOTH = 'sg_test_live_fraud_check_key'
    const inBoth = (path: string, body: object) => new NextRequest(`https://settlegrid.ai/api/${path}`, { method: 'POST', headers: { 'x-api-key': KEY_OF_BOTH }, body: JSON.stringify(body) })
    const pair = { apiKey: KEY_OF_BOTH, toolSlug: 'my-tool' }
    const check = async () => (await validateKey(inBoth('sdk/validate-key', pair))).status
    /** Another use of the key: with the proxy, which the buyer has no credit for, and with the test key check. */
    const otherUses = [
      ['a failed proxy request', 402, async () => (await proxy(inBoth('proxy/my-tool', {}), { params: Promise.resolve({ slug: 'my-tool' }) })).status],
      ['the test key check', 200, async () => (await validateTestKey(inBoth('sdk/test-validate', pair))).status],
    ] as const
    const uses = async (answer: number, request: () => Promise<number>) => {
      const usedAt = Date.now()
      expect(await request()).toBe(answer)
      await vi.waitFor(async () => expect(await lastUse()).toBe(usedAt))
      vi.setSystemTime(usedAt) // waiting moves the faked clock
    }
    beforeEach(() => pg.exec(`UPDATE tools SET proxy_endpoint = 'https://tool.example', name = 'Mine', pricing_config = '{"defaultCostCents":20000}'; UPDATE api_keys SET key_hash = '${KEY_OF_BOTH}'`).then(() => {}))

    it.each(otherUses)('not %s, for a key that never passed one', async (_name, answer, request) => {
      for (let i = 0; i < 2; i++) {
        await uses(answer, request)
        for (const path of ['meter', 'meter-with-metadata'] as const) expect(await send(path, {}, KEY_OF_BOTH)).toEqual([403, 'KEY_CHECK_REQUIRED'])
        pass(1)
      }
      expect(await books()).toEqual(untouched)
      expect(await check()).toBe(200)
      expect(await send('meter', {}, KEY_OF_BOTH)).toEqual([200, false])
    })

    it.each(otherUses)('not %s, after a refusal, also when the refusal has ended', async (_name, answer, request) => {
      await pg.exec(`UPDATE api_keys SET key_hash = '${KEY}'`)
      await refuseBuyer()
      await pg.exec(`UPDATE api_keys SET key_hash = '${KEY_OF_BOTH}'`)
      for (let i = 0; i < 50; i++) expect(await send('meter', {}, KEY_OF_BOTH)).toEqual([200, true])
      for (const seconds of [1, 60, 600]) {
        pass(seconds)
        if (seconds === 1) expect(await check()).toBe(429)
        await uses(answer, request)
        expect(await send('meter', {}, KEY_OF_BOTH)).toEqual([429, 'FRAUD_DETECTED'])
      }
      expect(await lastCheck()).toBe(start)
      expect(await check()).toBe(200)
      expect(await send('meter', {}, KEY_OF_BOTH)).toEqual([200, false])
    })

    it.each(otherUses)('a key that was used before the release keeps the time of that use, and %s does not change it', async (_name, answer, request) => {
      await pg.exec(`UPDATE api_keys SET last_used_at = to_timestamp(${start / 1000 - 1700})`)
      expect(await send('meter', {}, KEY_OF_BOTH)).toEqual([200, false])
      await uses(answer, request)
      expect(await lastCheck()).toBe(start - 1_700_000)
      pass(1901)
      await uses(answer, request)
      expect(await send('meter', {}, KEY_OF_BOTH)).toEqual([403, 'KEY_CHECK_REQUIRED'])
    })
  })

  it('stores a check as of when it began, before the answer, and never an earlier one over a later one', async () => {
    holder.isStoreSilent = true
    const slow = checkKey()
    pass(10)
    holder.isStoreSilent = false
    expect((await slow).status).toBe(200)
    expect(await lastCheck()).toBe(start)
    await checkKey()
    expect(await lastCheck()).toBe(start + 10_000)
    vi.setSystemTime(start + 5_000)
    await checkKey()
    expect(await lastCheck()).toBe(start + 10_000)
  })
})
