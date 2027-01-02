/**
 * Deleting an account ends its plan subscription at Stripe.
 *
 * Runs the real account routes, data-retention cron, billing webhook, change-plan and subscribe on a PostgreSQL server of its
 * own, with the schema's tables, so requests at the same time have a connection each. Stripe is a small in-memory stand-in; the login service, rate limiting, email, audit and logging are mocked.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle as drizzleInProcess } from 'drizzle-orm/pglite'
import { drizzle } from 'drizzle-orm/postgres-js'
import { eq, is, sql, SQL } from 'drizzle-orm'
import { getTableConfig, PgDialect, PgTable } from 'drizzle-orm/pg-core'
import { NextRequest } from 'next/server'

const H = vi.hoisted(() => {
  process.env.STRIPE_PRICE_SCALE = 'price_scale_test' // read when change-plan is loaded
  const missing = () => Object.assign(new Error('No such object'), { code: 'resource_missing' })
  const subs = new Map<string, { id: string; customer: string; status: string; developer?: string; price?: string; metadata?: object }>()
  const get = (id: string) => subs.get(id) ?? (() => { throw missing() })()
  // Like Stripe: cancelled ones are left out if no status is asked for, and a page can have more after it.
  const list = vi.fn(async (params: { customer: string; status?: string; starting_after?: string }) => {
    const all = [...subs.values()].filter((s) => s.customer === params.customer && (params.status ? s.status === params.status : s.status !== 'canceled'))
    if (all.length === 0) throw missing()
    const from = all.findIndex((s) => s.id === params.starting_after) + 1
    return { data: all.slice(from, from + 2), has_more: from + 2 < all.length }
  })
  const retrieve = vi.fn(async (id: string, _params?: object, _options?: { timeout?: number }) => ({ ...get(id), items: { data: [{ id: 'si_1', price: { id: get(id).price } }] } }))
  // Stripe's search finds ended ones too, if no status is asked for, but not one that is only just there.
  const search = vi.fn(async ({ query, limit, page }: { query: string; limit: number; page?: string }, _options?: { timeout?: number }) => {
    const wanted = /^status:'(\w+)' AND /.exec(query)?.[1]
    const all = [...subs.values()].filter((s) => query.endsWith(`metadata['developerId']:'${s.developer}'`) && (wanted ?? s.status) === s.status && !s.id.includes('new'))
    const [from, to] = [Number(page ?? 0), Number(page ?? 0) + limit]
    return { data: all.slice(from, to), has_more: to < all.length, next_page: to < all.length ? String(to) : null }
  })
  const cancel = vi.fn(async (id: string, _params?: object, _options?: { timeout?: number }) => {
    const sub = get(id)
    if (sub.status === 'canceled') throw missing()
    sub.status = 'canceled'
    return sub
  })
  const update = vi.fn(async (id: string, { items, metadata }: { items: { price: string }[]; metadata: object }) => {
    if (get(id).status === 'canceled') throw missing()
    return Object.assign(get(id), { price: items[0].price, metadata })
  })
  const customer = vi.fn(async () => ({ id: 'cus_1' }))
  // A checkout that is open can be paid: then it has a subscription and an invoice, whose payment can be refunded.
  const sessions = new Map<string, { id: string; customer: string | null; status: string; mode: string; metadata: object; created: number; subscription?: string; invoice?: string }>()
  const session = (id: string) => sessions.get(id) ?? (() => { throw missing() })()
  const checkout = vi.fn(async ({ customer: of, mode, metadata }: { customer: string; mode: string; metadata: object }) => {
    const id = `cs_${sessions.size + 1}`
    sessions.set(id, { id, customer: of, status: 'open', mode, metadata, created: Math.floor(Date.now() / 1000) })
    return { id, url: `https://checkout.example/${id}` }
  })
  // Those of everybody, two on a page, the newest first.
  const open = vi.fn(async (params: { created: { gte: number }; starting_after?: string }) => {
    const all = [...sessions.values()].filter((s) => s.created >= params.created.gte).reverse()
    const from = all.findIndex((s) => s.id === params.starting_after) + 1
    return { data: all.slice(from, from + 2), has_more: from + 2 < all.length }
  })
  const expire = vi.fn(async (id: string) => {
    if (session(id).status !== 'open') throw Object.assign(new Error('Only open checkouts can be expired'), { type: 'StripeInvalidRequestError', statusCode: 400 })
    return Object.assign(session(id), { status: 'expired' })
  })
  const payments = new Map<string, { paid: number; refunded: number }>()
  const keys = new Map<string, object>()
  const refund = vi.fn(async ({ payment_intent: id }: { payment_intent: string }, { idempotencyKey }: { idempotencyKey: string }) => {
    const payment = payments.get(id)!
    if (keys.has(idempotencyKey)) return keys.get(idempotencyKey)!
    if (payment.refunded === payment.paid) throw Object.assign(new Error('Charge has already been refunded'), { code: 'charge_already_refunded', statusCode: 400 })
    payment.refunded = payment.paid
    keys.set(idempotencyKey, { id: `re_${id}`, status: 'succeeded' })
    return keys.get(idempotencyKey)!
  })
  const invoice = vi.fn(async (id: string) => ({ id, payment_intent: `pi_${id}`, status: payments.has(`pi_${id}`) ? 'paid' : 'open', amount_paid: payments.get(`pi_${id}`)?.paid ?? 0 }))
  const stripe = { customers: { create: customer, update: customer }, checkout: { sessions: { create: checkout, list: open, expire, retrieve: async (id: string) => session(id) } }, invoices: { retrieve: invoice }, refunds: { create: refund }, subscriptions: { list, retrieve, search, cancel, update }, webhooks: { constructEvent: (body: string) => JSON.parse(body) } }
  return { db: null as unknown, customer, checkout, sessions, open, expire, payments, keys, refund, invoice, subs, list, retrieve, search, cancel, update, getStripeClient: vi.fn(() => stripe), deleteLogin: vi.fn() }
})

vi.mock('@/lib/db', () => ({ get db() { return H.db } }))
vi.mock('@/lib/rails', () => ({ getStripeClient: H.getStripeClient }))
vi.mock('@/lib/supabase/admin', () => ({ deleteSupabaseAuthUser: H.deleteLogin }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/audit', () => ({ writeAuditLog: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications', () => ({ sendNotificationEmail: vi.fn(async () => {}) }))
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => 'ok' }))
vi.mock('@/lib/email', () => {
  const t = () => ({ subject: 's', html: 'h' })
  return { sendEmail: vi.fn(async () => true), accountDeletedEmail: t, planChangedEmail: t, creditPurchaseConfirmationEmail: t, autoRefillConfirmationEmail: t, paymentFailedEmail: t }
})
vi.mock('@/lib/env', () => ({ getStripeWebhookSecret: () => 'whsec_fake', getAppUrl: () => 'https://test.settlegrid.ai', isLedgerPayerAnonymizeEnabled: () => false }))
vi.mock('@/lib/rate-limit', () => ({ authLimiter: {}, apiLimiter: {}, sdkLimiter: {}, checkRateLimit: async () => ({ success: true }), getClientIp: () => '203.0.113.9' }))
vi.mock('@/lib/middleware/auth', () => ({ requireDeveloper: async () => ({ id: DEV, email: 'person@example.com' }) }))
vi.mock('@supabase/ssr', () => {
  const user = { id: 'login-1', email: 'person@example.com', identities: [{ provider: 'github' }] }
  return { createServerClient: () => ({ auth: { getUser: async () => ({ data: { user } }), mfa: { listFactors: async () => ({ data: { totp: [] }, error: null }) } } }) }
})

import { DELETE as deleteDeveloper } from '@/app/api/dashboard/developer/account/route'
import { DELETE as deleteConsumer } from '@/app/api/consumer/account/route'
import { GET as retentionCron } from '@/app/api/cron/data-retention/route'
import { POST as billingWebhook } from '@/app/api/billing/webhook/route'
import { POST as changePlan } from '@/app/api/billing/change-plan/route'
import { POST as subscribe } from '@/app/api/billing/subscribe/route'
import * as schema from '@/lib/db/schema'
import { logger } from '@/lib/logger'
import { startPostgres } from '@/test-utils/real-postgres'

const DEV = '00000000-0000-0000-0000-0000000000a1'
const [CONSUMER, TOOL, LOGIN] = ['00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000c1', 'login-1']

const [LIST, UPDATE, CANCEL, RETRIEVE, SEARCH, OPEN, EXPIRE, REFUND, CHECKOUT] = [H.list.getMockImplementation()!, H.update.getMockImplementation()!, H.cancel.getMockImplementation()!, H.retrieve.getMockImplementation()!, H.search.getMockImplementation()!, H.open.getMockImplementation()!, H.expire.getMockImplementation()!, H.refund.getMockImplementation()!, H.checkout.getMockImplementation()!]

let server: Awaited<ReturnType<typeof startPostgres>>
let db: ReturnType<typeof drizzle>

const use = (next: typeof db) => void (H.db = db = next)

/** SQL for the tables of lib/db/schema: columns, defaults and uniqueness, no indexes or foreign keys. */
function tablesSql(): string {
  const literal = (value: unknown) =>
    is(value, SQL) ? new PgDialect().sqlToQuery(value).sql : `'${typeof value === 'object' ? JSON.stringify(value) : value}'`
  return Object.values(schema).filter((t) => is(t, PgTable)).map((table) => {
    const { name, columns } = getTableConfig(table)
    return `CREATE TABLE "${name}" (${columns.map((c) => [
      `"${c.name}" ${c.getSQLType()}`, c.primary && 'PRIMARY KEY', c.notNull && 'NOT NULL', c.isUnique && 'UNIQUE',
      c.default !== undefined && `DEFAULT ${literal(c.default)}`,
    ].filter(Boolean).join(' ')).join(', ')});`
  }).join('\n')
}

beforeAll(async () => {
  server = await startPostgres()
  use(drizzle(server.client, { schema }))
  await db.execute(sql.raw(tablesSql()))
}, 60_000)

afterAll(() => server?.stop())

beforeEach(async () => {
  vi.clearAllMocks()
  H.deleteLogin.mockReset().mockResolvedValue(undefined)
  for (const kept of [H.subs, H.sessions, H.payments, H.keys]) kept.clear()
  stripeAnswers()
  await db.execute(sql`TRUNCATE developers, consumers, tools, compliance_exports, processed_webhook_events CASCADE`)
})

/** At once, and after a failure or delay. */
function stripeAnswers() {
  for (const [mock, answer] of [[H.list, LIST], [H.cancel, CANCEL], [H.retrieve, RETRIEVE], [H.search, SEARCH], [H.open, OPEN], [H.expire, EXPIRE], [H.refund, REFUND]] as [Mock, Mock][]) mock.mockReset().mockImplementation(answer)
}

const url = 'http://localhost/api/test'
const deleteRequest = () => new NextRequest(url, { method: 'DELETE', headers: { 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ confirm: 'DELETE' }) })
const runCron = () => retentionCron(new NextRequest(url))
const sendEvent = (id: string, type: string, object: Record<string, unknown>, created = Math.floor(Date.now() / 1000)) =>
  billingWebhook(new NextRequest(url, { method: 'POST', headers: { 'stripe-signature': 'sig' }, body: JSON.stringify({ id, type, created, data: { object } }) }))
const checkoutCompleted = (eventId: string, subscription: string, developerId = DEV, extra = {}) =>
  sendEvent(eventId, 'checkout.session.completed', { id: 'cs_1', mode: 'subscription', subscription, customer: H.subs.get(subscription)?.customer, amount_total: 0, metadata: { developerId, plan: 'scale' }, ...extra })

const updated = (eventId: string) => sendEvent(eventId, 'customer.subscription.updated', { id: 'sub_1', status: 'active', metadata: { developerId: DEV, plan: 'scale' } })

const addSub = (id: string, status = 'active', customer = 'cus_1') => H.subs.set(id, { id, customer, status, developer: DEV })
const status = (id: string) => H.subs.get(id)?.status
/** Checkouts of other people, for plans and for credit that is used for this developer's tool. */
const addOthers = () => [['subscription', 'dev-2'], ['payment', DEV], ['payment', DEV]].forEach(([mode, developerId], i) => H.sessions.set(`cs_other_${i}`, { id: `cs_other_${i}`, customer: null, status: 'open', mode, metadata: { developerId }, created: Math.floor(Date.now() / 1000) }))

/** One person: a paying developer with a tool, and the buyer account with the same login. */
async function seed(ids: { stripeCustomerId?: string | null; stripeSubscriptionId?: string | null } = {}) {
  const stripeIds = { stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1', ...ids }
  await db.insert(schema.developers).values({ id: DEV, email: 'person@example.com', supabaseUserId: LOGIN, tier: 'scale', ...stripeIds })
  await db.insert(schema.consumers).values({ id: CONSUMER, email: 'person@example.com', supabaseUserId: LOGIN })
  await db.insert(schema.tools).values({ id: TOOL, developerId: DEV, name: 'Tool', slug: 'tool', status: 'active' })
}

const developer = async () => (await db.select().from(schema.developers).where(eq(schema.developers.id, DEV)))[0]
const toolStatus = async () => (await db.select().from(schema.tools))[0].status
const deletionStatuses = async () => (await db.select().from(schema.complianceExports)).map((r) => r.status)
async function expectWiped() {
  const email = `deleted-${DEV}@deleted.settlegrid.ai`
  expect(await developer()).toMatchObject({ email, supabaseUserId: null, stripeCustomerId: null, stripeSubscriptionId: null, tier: 'standard' })
}

describe('account deletion ends the plan subscription', () => {
  it.each([['developer', deleteDeveloper], ['buyer', deleteConsumer]])('from the %s account: cancelled before the login, the tools or the row change', async (_door, route) => {
    await seed()
    addSub('sub_1')
    let before: unknown
    H.cancel.mockImplementationOnce(async (id) => {
      const row = await developer()
      before = { email: row.email, subscription: row.stripeSubscriptionId, tool: await toolStatus(), loginRemoved: H.deleteLogin.mock.calls.length > 0 }
      return CANCEL(id)
    })
    expect([(await route(deleteRequest())).status, status('sub_1')]).toEqual([200, 'canceled'])
    expect(before).toEqual({ email: 'person@example.com', subscription: 'sub_1', tool: 'active', loginRemoved: false })
    expect(H.deleteLogin).toHaveBeenCalledWith(LOGIN)
    await expectWiped()
  })

  it.each([
    ['one that runs is stored', 'active', async () => {}],
    ['one that has ended is stored', 'canceled', async () => {}],
    ['a late event stores one that has ended over one that runs', 'active', async () => {
      addSub('sub_old', 'canceled')
      expect((await checkoutCompleted('evt_late', 'sub_old')).status).toBe(200)
      expect((await developer()).stripeSubscriptionId).toBe('sub_old')
    }],
  ])('cancels every subscription when the customer id is not known: %s', async (_case, stored, arrange) => {
    await seed({ stripeCustomerId: null })
    addSub('sub_1', stored)
    addSub('sub_other', 'past_due')
    addSub('sub_expired', 'incomplete_expired')
    H.subs.set('sub_stranger', { id: 'sub_stranger', customer: 'cus_2', status: 'active' })
    await arrange()
    expect((await deleteDeveloper(deleteRequest())).status).toBe(200)
    expect(['sub_1', 'sub_other', 'sub_expired', 'sub_stranger'].map(status)).toEqual(['canceled', 'canceled', 'incomplete_expired', 'active'])
    await expectWiped()
  })

  it.each([['names', {}], ['does not name', { customer: null }]])('finds a subscription of another customer that an older checkout has replaced in the row, and that no search shows yet: its event %s the customer', async (_case, extra) => {
    await seed()
    addSub('sub_1', 'canceled')
    addSub('sub_new', 'active', 'cus_2')
    for (const id of ['sub_new', 'sub_1']) expect((await checkoutCompleted(`evt_${id}`, id, DEV, extra)).status).toBe(200)
    expect([(await developer()).stripeSubscriptionId, status('sub_new')]).toEqual(['sub_1', 'active'])
    expect([(await deleteDeveloper(deleteRequest())).status, status('sub_new')]).toEqual([200, 'canceled'])
  })

  it('finds a running subscription of the customer after pages of ones that expired, although no search shows it', async () => {
    await seed({ stripeSubscriptionId: null })
    for (let i = 0; i < 5; i++) addSub(`sub_expired_${i}`, 'incomplete_expired')
    addSub('sub_new')
    expect([(await deleteDeveloper(deleteRequest())).status, status('sub_new')]).toEqual([200, 'canceled'])
  })

  it.each([
    ['that the stored subscription belongs to', 'cus_1', () => H.search.mockResolvedValue({ data: [], has_more: false, next_page: null })],
    ['that only a search finds', 'cus_2', () => {}],
  ])('looks under both customers, the stored one and the one %s', async (_case, customer, arrange) => {
    await seed({ stripeCustomerId: 'cus_2' })
    addSub('sub_1', 'canceled', customer)
    addSub('sub_a')
    addSub('sub_b', 'active', 'cus_2')
    arrange()
    expect((await deleteDeveloper(deleteRequest())).status).toBe(200)
    expect([...H.subs.values()].map((sub) => sub.status)).toEqual(['canceled', 'canceled', 'canceled'])
  })

  it.each([
    ['every page', () => {}, 200],
    ['a later page fails', () => H.search.mockImplementation((params) => (params.page ? Promise.reject(new Error('Stripe is down')) : SEARCH(params))), 500],
    ['Stripe does not say where the next page is', () => H.search.mockImplementation(async (params) => ({ ...(await SEARCH(params)), next_page: null })), 500],
  ])('a search with more than one page of ended ones, and a running one that only the customer on the last page leads to: %s', async (_case, arrange, answer) => {
    await seed()
    for (let i = 1; i <= 200; i++) addSub(`sub_${i}`, 'canceled')
    addSub('sub_201', 'canceled', 'cus_3')
    H.subs.set('sub_last', { id: 'sub_last', customer: 'cus_3', status: 'active' })
    arrange()
    expect((await deleteDeveloper(deleteRequest())).status).toBe(answer)
    expect([status('sub_last'), H.deleteLogin.mock.calls.length, (await developer()).stripeCustomerId]).toEqual(answer === 200 ? ['canceled', 1, null] : ['active', 0, 'cus_1'])
  })

  it.each([
    ['already cancelled', () => addSub('sub_1', 'canceled')],
    ['unknown to Stripe', () => {}],
    ['cancelled by someone else in between', () => {
      addSub('sub_1')
      H.cancel.mockRejectedValueOnce(Object.assign(new Error('No such subscription'), { code: 'resource_missing' }))
    }],
  ])('completes when the subscription is %s', async (_case, arrange) => {
    await seed()
    arrange()
    expect([(await deleteDeveloper(deleteRequest())).status, H.list.mock.calls.length > 0]).toEqual([200, true])
    await expectWiped()
  })

  it.each([['none', 0], ['one', 1]])('an account without Stripe ids is wiped once Stripe has none left: it has %s', async (_case, count) => {
    await seed({ stripeCustomerId: null, stripeSubscriptionId: null })
    if (count) addSub('sub_1')
    H.search.mockRejectedValueOnce(new Error('Stripe is down'))
    expect([(await deleteDeveloper(deleteRequest())).status, await deletionStatuses(), H.deleteLogin.mock.calls.length]).toEqual([500, ['failed'], 0])
    H.deleteLogin.mockImplementationOnce(async () => expect(status('sub_1')).toBe(count ? 'canceled' : undefined))
    await runCron()
    expect(await deletionStatuses()).toEqual(['completed'])
    await expectWiped()
  })
})

describe('when a step fails', () => {
  it.each([
    ['listing at Stripe', () => H.list.mockRejectedValueOnce(new Error('Stripe is down')), 0],
    ['searching at Stripe', () => H.search.mockRejectedValueOnce(new Error('Stripe is down')), 0],
    ['cancelling at Stripe', () => H.cancel.mockRejectedValueOnce(new Error('Stripe is down')), 2],
    ['removing the login, after the cancellation', () => H.deleteLogin.mockRejectedValueOnce(new Error('login service is down')), 1],
  ])('%s: nothing is wiped, and the cron finishes it, without cancelling again what has ended', async (_step, breakIt, cancels) => {
    await seed()
    addSub('sub_1')
    breakIt()
    expect((await deleteDeveloper(deleteRequest())).status).toBe(500)
    expect(await deletionStatuses()).toEqual(['failed'])
    expect(await developer()).toMatchObject({ email: 'person@example.com', supabaseUserId: LOGIN, stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1' })
    expect((await runCron()).status).toBe(200)
    expect([await deletionStatuses(), status('sub_1'), H.cancel.mock.calls.length]).toEqual([['completed'], 'canceled', cancels || 1])
    await expectWiped()
  })
})

describe('when Stripe is slow', () => {
  // The clock is faked here, and can't wait for a server. pglite runs in this process.
  let [pg, onServer]: [PGlite?, typeof db?] = []
  beforeAll(async () => {
    [pg, onServer] = [new PGlite(), db]
    await pg.exec(tablesSql())
    use(drizzleInProcess(pg, { schema }) as unknown as typeof db)
  }, 60_000)
  afterAll(() => {
    use(onServer!)
    return pg!.close()
  })
  afterEach(() => void vi.useRealTimers())

  /** Moves the clock on to the next answer, or to when the call is given up, until the work is done. */
  async function inFakeTime<T>(work: Promise<T>): Promise<T> {
    let isDone = false
    void work.catch(() => {}).then(() => { isDone = true })
    while (!isDone) await new Promise((resolve) => setImmediate(resolve)).then(() => vi.advanceTimersToNextTimerAsync())
    return work
  }

  it.each([
    ['every call takes 3 seconds', 3_000, 0],
    ['every call takes 7 seconds, and the search has 5 pages', 7_000, 400],
    ['every call takes almost as long as it may', 7_900, 0],
  ])('%s: the deletion stops in time and is recorded as failed, and each retry ends more subscriptions', async (_case, ms, ended) => {
    await seed()
    for (let i = 1; i <= ended; i++) addSub(`sub_ended_${i}`, 'canceled')
    for (let i = 1; i <= 12; i++) addSub(`sub_${i}`, 'active', i < 12 ? 'cus_1' : 'cus_3')
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    for (const mock of [H.list, H.cancel, H.retrieve, H.search, H.open] as Mock[]) {
      const answer = mock.getMockImplementation()!
      mock.mockImplementation((...args) => new Promise((resolve, reject) => setTimeout(() => answer(...args).then(resolve, reject), ms)))
    }
    const running = () => [...H.subs.values()].filter((s) => s.status !== 'canceled').length
    const start = Date.now()
    expect((await inFakeTime(deleteDeveloper(deleteRequest()))).status).toBe(500)
    expect(Date.now() - start).toBeLessThanOrEqual(25_000)
    expect([status('sub_1'), await deletionStatuses(), H.deleteLogin.mock.calls.length]).toEqual(['canceled', ['failed'], 0])
    expect(await developer()).toMatchObject({ email: 'person@example.com', stripeSubscriptionId: 'sub_1' })
    for (let left = running(); left > 0; left = running()) {
      await inFakeTime(runCron())
      expect(running()).toBeLessThan(left)
    }
    // The last look before the wipe has 8 seconds, for two calls or more: if they take longer, the retries go on.
    await inFakeTime(runCron())
    expect([await deletionStatuses(), (await developer()).stripeCustomerId]).toEqual(ms === 3_000 ? [['completed'], null] : [['failed'], 'cus_1'])
    stripeAnswers()
    await inFakeTime(runCron())
    expect(await deletionStatuses()).toEqual(['completed'])
    await expectWiped()
  })

  it('an account with many ended subscriptions and customers is done after some retries, although Stripe refuses calls above 25 a second', async () => {
    await seed()
    for (let i = 1; i <= 300; i++) addSub(`sub_ended_${i}`, 'canceled', `cus_${i % 60}`)
    for (let i = 0; i < 60; i++) {
      addSub(`sub_new_${i}`, 'active', `cus_${i}`)
      await checkoutCompleted(`evt_${i}`, `sub_new_${i}`)
    }
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const made: number[] = []
    let [atOnce, most, refused] = [0, 0, 0]
    for (const mock of [H.list, H.cancel, H.retrieve, H.search, H.open] as Mock[]) {
      const answer = mock.getMockImplementation()!
      mock.mockImplementation(async (...args) => {
        most = Math.max(most, ++atOnce)
        await new Promise((resolve) => setTimeout(resolve, 200))
        atOnce--
        if (made.filter((at) => at > Date.now() - 1000).length >= 25 && ++refused) throw Object.assign(new Error('Too many requests'), { statusCode: 429 })
        made.push(Date.now())
        return answer(...args)
      })
    }
    const start = Date.now()
    await inFakeTime(deleteDeveloper(deleteRequest()))
    expect(Date.now() - start).toBeLessThanOrEqual(40_000)
    for (let tries = 1; (await deletionStatuses())[0] !== 'completed'; tries++) {
      expect(tries).toBeLessThan(5)
      await inFakeTime(runCron())
    }
    expect([[...H.subs.values()].filter((s) => s.status !== 'canceled'), most <= 10, refused > 0]).toEqual([[], true, true])
    await expectWiped()
  })
})

describe('other requests at the same time', () => {
  describe.each([
    ['with a Stripe customer', { stripeSubscriptionId: null }],
    ['without any Stripe id', { stripeCustomerId: null, stripeSubscriptionId: null }],
    ['with only a subscription', { stripeCustomerId: null }],
    ['with a subscription of another customer', { stripeCustomerId: 'cus_2' }],
  ])('a checkout during the deletion, then a late event of an ended subscription, for an account %s', (_ids, ids) => {
    const checkouts = async () => {
      for (const id of ['sub_new', 'sub_late']) expect((await checkoutCompleted(`evt_${id}`, id)).status).toBe(200)
    }
    beforeEach(() => addSub('sub_late', 'canceled', 'cus_2'))

    it('the event of the checkout cancels its subscription', async () => {
      await seed(ids)
      addSub('sub_1')
      H.deleteLogin.mockImplementationOnce(async () => {
        addSub('sub_new')
        await checkouts()
      })
      expect((await deleteDeveloper(deleteRequest())).status).toBe(200)
      expect(status('sub_new')).toBe('canceled')
      await expectWiped()
    })

    it('if Stripe fails then, the deletion is not completed until a retry has cancelled the subscription', async () => {
      await seed(ids)
      const before = await developer()
      H.deleteLogin.mockImplementationOnce(async () => {
        for (const id of [before.stripeSubscriptionId, 'sub_new']) if (id) addSub(id)
        H.cancel.mockRejectedValue(new Error('Stripe is down'))
        expect((await checkoutCompleted('evt_sub_new', 'sub_new')).status).toBe(500)
        await checkoutCompleted('evt_sub_late', 'sub_late')
        stripeAnswers()
        expect(await developer()).toEqual(before)
      })
      expect((await deleteDeveloper(deleteRequest())).status).toBe(500)
      expect([status('sub_new'), await deletionStatuses()]).toEqual(['active', ['failed']])
      await runCron()
      expect([[...H.subs.values()].filter((sub) => sub.status !== 'canceled'), await deletionStatuses()]).toEqual([[], ['completed']])
      await checkouts()
      await expectWiped()
    })
  })

  it.each([['no event of it has arrived', () => {}], ['Stripe fails then', () => H.list.mockImplementation(() => { throw new Error('Stripe is down') })]])('the last look before the wipe finds a new subscription although %s', async (_case, arrange) => {
    await seed()
    addSub('sub_1')
    H.deleteLogin.mockImplementationOnce(async () => void [addSub('sub_new'), arrange()])
    expect((await deleteDeveloper(deleteRequest())).status).toBe(500)
    expect(await developer()).toMatchObject({ email: 'person@example.com', stripeCustomerId: 'cus_1' })
    H.list.mockImplementation(LIST)
    await runCron()
    expect([status('sub_new'), await deletionStatuses()]).toEqual(['canceled', ['completed']])
    await expectWiped()
  })

  /** Waits until a statement waits for a lock, or the work is over without that. */
  const untilItWaits = async (work: Promise<unknown>) => {
    let isOver = false
    void work.then(() => { isOver = true })
    while (!isOver && (await db.execute(sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
  }

  it('the last look before the wipe waits for an event that is being stored, and sees the customer that it wrote down', async () => {
    await seed()
    addSub('sub_1')
    addSub('sub_new', 'active', 'cus_9')
    const transaction = db.transaction.bind(db)
    let commit = () => {}
    const held = new Promise<void>((resolve) => { commit = resolve })
    const stored = new Promise<void>((isStored) => void vi.spyOn(db, 'transaction').mockImplementationOnce((work, config) => transaction(async (tx) => {
      const result = await work(tx)
      isStored()
      await held
      return result
    }, config)))
    const event = checkoutCompleted('evt_new', 'sub_new')
    await stored
    const deleting = deleteDeveloper(deleteRequest())
    await untilItWaits(deleting)
    commit()
    expect([(await event).status, (await deleting).status, status('sub_new'), await deletionStatuses()]).toEqual([200, 500, 'active', ['failed']])
    await runCron()
    expect([status('sub_new'), await deletionStatuses()]).toEqual(['canceled', ['completed']])
    await expectWiped()
  })

  it.each([
    ['checkout.session.completed', () => checkoutCompleted('evt_new', 'sub_new'), 'canceled'],
    ['customer.subscription.updated', () => updated('evt_new'), 'active'],
  ])('%s, if it waits for the row, sees a deletion that was asked for meanwhile', async (_type, send, after) => {
    await seed({ stripeSubscriptionId: null })
    await db.update(schema.developers).set({ tier: 'standard' })
    addSub('sub_new')
    let event: Promise<Response> | undefined
    await db.transaction(async (tx) => {
      await tx.update(schema.developers).set({ balanceCents: 5 }) // a sale
      event = send()
      await untilItWaits(event)
      await db.insert(schema.complianceExports).values({ requestType: 'data-deletion', entityType: 'provider', entityId: DEV, status: 'pending' })
    })
    expect([(await event)?.status, status('sub_new')]).toEqual([200, after])
    expect(await developer()).toMatchObject({ tier: 'standard', stripeSubscriptionId: null, balanceCents: 5 })
  })

  it('a request and the cron retry at the same time both end well', async () => {
    await seed()
    addSub('sub_1')
    await db.insert(schema.complianceExports).values({ requestType: 'data-deletion', entityType: 'provider', entityId: DEV, status: 'failed' })
    H.cancel.mockImplementationOnce(async (id) => {
      await runCron() // finishes the whole deletion while the request waits for Stripe
      return CANCEL(id)
    })
    expect((await deleteDeveloper(deleteRequest())).status).toBe(200)
    expect(H.cancel).toHaveBeenCalledTimes(2)
    expect(await deletionStatuses()).toEqual(['completed', 'completed'])
    await expectWiped()
  })

  describe('a plan change', () => {
    const old = { price: 'price_builder_test', metadata: { developerId: DEV, plan: 'builder' } }
    const ask = (route: typeof changePlan) => route(new NextRequest(url, { method: 'POST', body: JSON.stringify({ plan: 'scale' }) }))
    const failDeletion = async () => {
      H.cancel.mockRejectedValueOnce(new Error('Stripe is down'))
      expect((await deleteDeveloper(deleteRequest())).status).toBe(500)
    }
    beforeEach(async () => {
      await seed()
      await db.update(schema.developers).set({ tier: 'builder' })
      H.subs.set('sub_1', { id: 'sub_1', customer: 'cus_1', status: 'active', developer: DEV, ...old })
    })

    it('reaches Stripe and the row of a live account', async () => {
      expect((await ask(changePlan)).status).toBe(200)
      expect([H.subs.get('sub_1')?.price, (await developer()).tier]).toEqual(['price_scale_test', 'scale'])
    })

    it('is done, or has failed, before a deletion that comes meanwhile looks at Stripe', async () => {
      for (const [answer, plan] of [[500, 'builder'], [200, 'scale']] as const) {
        let deleting: Promise<Response> | undefined
        H.update.mockImplementationOnce(async (...args) => {
          if (answer === 500) throw new Error('Stripe is down')
          deleting = deleteDeveloper(deleteRequest())
          await new Promise((resolve) => setTimeout(resolve, 50))
          expect(H.cancel).not.toHaveBeenCalled()
          return UPDATE(...args)
        })
        expect((await ask(changePlan)).status).toBe(answer)
        if (!deleting) expect((await developer()).tier).toBe(plan)
        else expect([(await deleting).status, H.subs.get('sub_1')]).toMatchObject([200, { status: 'canceled', price: `price_${plan}_test` }])
      }
      await expectWiped()
    })

    it.each([
      ['completed', async () => expect((await deleteDeveloper(deleteRequest())).status).toBe(200)],
      ['failed', failDeletion],
    ])('is refused if a deletion is %s just before it, and asks Stripe for no change', async (deletion, runDeletion) => {
      H.retrieve.mockImplementationOnce(async (...args) => {
        const answer = await RETRIEVE(...args)
        await runDeletion()
        return answer
      })
      const res = await ask(changePlan)
      expect([res.status, (await res.json()).code, await deletionStatuses()]).toEqual([409, 'ACCOUNT_CLOSING', [deletion]])
      expect(H.update).not.toHaveBeenCalled()
      if (deletion === 'completed') return expectWiped()
      expect([H.subs.get('sub_1'), (await developer()).tier]).toMatchObject([old, 'builder'])
    })

    it('or a new plan after a failed deletion is refused before Stripe is asked', async () => {
      await failDeletion()
      H.getStripeClient.mockClear()
      for (const route of [changePlan, subscribe]) expect((await ask(route)).status).toBe(409)
      expect(H.getStripeClient).not.toHaveBeenCalled()
      await runCron()
      await expectWiped()
    })
  })
})

describe.each([['a new', null], ['the stored', 'cus_1']])('starting a plan with %s Stripe customer', (_customer, stripeCustomerId) => {
  const ask = async () => {
    const res = await subscribe(new NextRequest(url, { method: 'POST', body: JSON.stringify({ plan: 'scale', billing_address: { country: 'US' } }) }))
    return [res.status, (await res.json()).code]
  }
  beforeEach(() => seed({ stripeCustomerId, stripeSubscriptionId: null }))

  it('opens a checkout for a live account', async () => {
    expect([await ask(), (await developer()).stripeCustomerId]).toEqual([[201, undefined], 'cus_1'])
  })

  it.each([['the customer', 0], ['the checkout', 1]])('is refused if the account is deleted after it was read, just before the Stripe call for %s', async (_call, done) => {
    const transaction = db.transaction.bind(db)
    let count = 0
    const spy = vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      if (count++ === done) expect((await deleteDeveloper(deleteRequest())).status).toBe(200)
      return transaction(...args)
    })
    const answer = await ask()
    spy.mockRestore()
    expect([answer, H.customer.mock.calls.length, H.checkout.mock.calls.length]).toEqual([[409, 'ACCOUNT_CLOSING'], done, 0])
    await expectWiped()
  })

  it.each([['the customer', H.customer], ['the checkout', H.checkout]] as [string, Mock][])('a deletion that comes during the Stripe call for %s looks at Stripe after the last such call', async (_call, mock) => {
    let deleting: Promise<Response> | undefined
    mock.mockImplementationOnce(async () => {
      deleting = deleteDeveloper(deleteRequest())
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(H.search).not.toHaveBeenCalled()
      return { id: 'cus_1', url: 'https://checkout.example' }
    })
    const [answer] = await ask()
    expect([(await deleting)?.status, answer]).toEqual([200, H.checkout.mock.calls.length ? 201 : 409])
    expect(Math.max(...[H.customer, H.checkout].flatMap((m) => m.mock.invocationCallOrder))).toBeLessThan(H.search.mock.invocationCallOrder[0] ?? 0) // 0: Stripe was not asked
    await expectWiped()
  })
})

describe('an open checkout', () => {
  const PRICE = 2900
  const start = async () => {
    const res = await subscribe(new NextRequest(url, { method: 'POST', body: JSON.stringify({ plan: 'scale' }) }))
    return (await res.json()).checkoutUrl.split('/').pop() as string
  }
  /** The person pays on Stripe's page. Gives a function that sends the event, which says when that was. */
  function pay(id: string, { amount = PRICE, at = Date.now(), isPaid = true } = {}) {
    const session = Object.assign(H.sessions.get(id)!, { status: 'complete', subscription: `sub_new_${id}`, invoice: `in_${id}` })
    addSub(session.subscription, 'active', session.customer!)
    if (isPaid && amount) H.payments.set(`pi_in_${id}`, { paid: amount, refunded: 0 })
    const object = { ...session, mode: 'subscription', amount_total: amount, metadata: { developerId: DEV, plan: 'scale' } }
    return () => sendEvent(`evt_${id}`, 'checkout.session.completed', object, Math.floor(at / 1000))
  }
  const paidAndRefunded = (id: string) => Object.values(H.payments.get(`pi_in_${id}`) ?? {})
  beforeEach(() => seed({ stripeCustomerId: null, stripeSubscriptionId: null }))

  it('of each customer can not be paid any more once the account is deleted', async () => {
    const ids = [await start(), await start(), await start()]
    await db.update(schema.developers).set({ stripeCustomerId: null })
    H.customer.mockResolvedValueOnce({ id: 'cus_2' })
    ids.push(await start())
    expect([...H.sessions.values()].map((s) => s.customer)).toEqual(['cus_1', 'cus_1', 'cus_1', 'cus_2'])
    H.deleteLogin.mockImplementationOnce(async () => expect(ids.map((id) => H.sessions.get(id)?.status)).toEqual(ids.map(() => 'expired')))
    expect((await deleteDeveloper(deleteRequest())).status).toBe(200)
    expect(H.deleteLogin).toHaveBeenCalledTimes(1)
    await expectWiped()
  })

  describe('from before the release, of a customer that is neither in the row nor written down, and that no search leads to', () => {
    const legacy = async () => {
      addOthers()
      const id = await start()
      addOthers()
      await db.update(schema.developers).set({ stripeCustomerId: 'cus_9' })
      await db.delete(schema.processedWebhookEvents)
      return id
    }
    const others = () => [...H.sessions.values()].filter((s) => s.id.startsWith('cs_other')).map((s) => s.status)

    it('can not be paid any more when the login is removed, and those of others can', async () => {
      const id = await legacy()
      H.deleteLogin.mockImplementationOnce(async () => expect(H.sessions.get(id)?.status).toBe('expired'))
      expect([(await deleteDeveloper(deleteRequest())).status, others()]).toEqual([200, ['open', 'open', 'open']])
      expect(H.deleteLogin).toHaveBeenCalledTimes(1)
      await expectWiped()
    })
    it.each([
      ['a minute before the deletion', async (id: string) => void pay(id)],
      ['just before the deletion ends it', async (id: string) => void H.expire.mockImplementationOnce(async () => { pay(id); return EXPIRE(id) })],
      ['after the deletion has looked at it, before the last look', async (id: string) => {
        H.open.mockResolvedValueOnce({ data: [], has_more: false })
        H.deleteLogin.mockImplementationOnce(async () => void pay(id))
      }],
      ['during the last look', async (id: string) => {
        H.open.mockResolvedValueOnce({ data: [], has_more: false }).mockImplementationOnce(async (params) => {
          const page = structuredClone(await OPEN(params))
          pay(id)
          return page
        })
      }],
    ])('is paid %s, and no event comes: nothing is wiped while its subscription runs', async (_when, arrange) => {
      const id = await legacy()
      await arrange(id)
      await deleteDeveloper(deleteRequest())
      if (status(`sub_new_${id}`) !== 'canceled') expect([await deletionStatuses(), (await developer()).email]).toEqual([['failed'], 'person@example.com'])
      await runCron()
      expect([await deletionStatuses(), status(`sub_new_${id}`), others()]).toEqual([['completed'], 'canceled', ['open', 'open', 'open']])
      await expectWiped()
    })
    it('leaves the deletion for a retry if Stripe does not give a page of the checkouts', async () => {
      const id = await legacy()
      H.open.mockImplementation((params) => (params.starting_after ? Promise.reject(new Error('Stripe is down')) : OPEN(params)))
      expect([(await deleteDeveloper(deleteRequest())).status, await deletionStatuses(), H.deleteLogin.mock.calls.length]).toEqual([500, ['failed'], 0])
      H.open.mockImplementation(OPEN)
      await runCron()
      expect([H.sessions.get(id)?.status, await deletionStatuses()]).toEqual(['expired', ['completed']])
    })
  })

  it('that Stripe fails to end leaves the deletion for a retry', async () => {
    const id = await start()
    H.expire.mockRejectedValueOnce(new Error('Stripe is down'))
    expect([(await deleteDeveloper(deleteRequest())).status, await deletionStatuses(), H.deleteLogin.mock.calls.length]).toEqual([500, ['failed'], 0])
    await runCron()
    expect([H.sessions.get(id)?.status, await deletionStatuses()]).toEqual(['expired', ['completed']])
  })

  it.each([
    ['just before the deletion ends it', async (id: string, paid: () => void) => void H.expire.mockImplementationOnce(async () => { paid(); return EXPIRE(id) })],
    ['while the login is removed, on a page that the deletion did not find', async (id: string, paid: () => void) => {
      H.open.mockResolvedValue({ data: [], has_more: false })
      H.deleteLogin.mockImplementationOnce(async () => paid())
    }],
  ])('that is paid %s: no subscription is left, and the payment is given back once', async (_when, arrange) => {
    const id = await start()
    let send = async (): Promise<Response> => { throw new Error('not paid') }
    await arrange(id, () => { send = pay(id) })
    await deleteDeveloper(deleteRequest())
    await runCron()
    expect([await deletionStatuses(), status(`sub_new_${id}`), paidAndRefunded(id)]).toEqual([['completed'], 'canceled', [PRICE, 0]])
    for (let i = 0; i < 2; i++) expect([(await send()).status, paidAndRefunded(id)]).toEqual([200, [PRICE, PRICE]])
    expect(H.keys.size).toBe(1)
    await expectWiped()
  })

  it.each([
    ['Stripe fails to refund it at first', () => void H.refund.mockRejectedValueOnce(new Error('Stripe is down')), [500, 200]],
    ['the answer to the refund is lost', () => void H.refund.mockImplementationOnce(async (...args) => Promise.reject([await REFUND(...args), new Error('no answer')][1])), [500, 200]],
    ['it was refunded by hand', (id: string) => void Object.assign(H.payments.get(`pi_in_${id}`)!, { refunded: PRICE }), [200, 200]],
  ])('that is paid after a deletion was asked for, and %s: the whole payment is given back once', async (_case, arrange, answers) => {
    const id = await start()
    H.deleteLogin.mockRejectedValueOnce(new Error('login service is down'))
    H.open.mockResolvedValue({ data: [], has_more: false })
    expect((await deleteDeveloper(deleteRequest())).status).toBe(500)
    const send = pay(id)
    arrange(id)
    for (const answer of answers) expect((await send()).status).toBe(answer)
    expect([status(`sub_new_${id}`), paidAndRefunded(id)]).toEqual(['canceled', [PRICE, PRICE]])
  })

  it.each([
    ['before the deletion was asked for, with a late event', { at: Date.now() - 3600_000 }, [PRICE, 0]],
    ['after it, for nothing', { amount: 0 }, []],
  ])('that is completed %s: the subscription is cancelled, and nothing is given back', async (_case, how, money) => {
    const id = await start()
    H.open.mockResolvedValue({ data: [], has_more: false })
    await deleteDeveloper(deleteRequest())
    expect([(await pay(id, how)()).status, status(`sub_new_${id}`), paidAndRefunded(id)]).toEqual([200, 'canceled', money])
    expect([H.refund.mock.calls.length, vi.mocked(logger.error).mock.calls]).toEqual([0, []])
  })

  it.each([
    ['after it: the payment is given back once', 1, PRICE, 'event'],
    ['after it, and the refund was noted before: the payment is given back once', 1, PRICE, 'noted'],
    ['before it: nothing is given back', -1, 0, 'event'],
  ])('whose event comes, or comes again, when the clean-up has removed the request for the deletion, completed %s', async (_case, seconds, refunded, before) => {
    const id = await start()
    H.open.mockResolvedValue({ data: [], has_more: false })
    await deleteDeveloper(deleteRequest())
    const asked = Date.now() - 32 * 86400_000
    // Two requests: the first one counts, also if they are removed on different days.
    await db.insert(schema.complianceExports).values({ requestType: 'data-deletion', entityType: 'provider', entityId: DEV, status: 'completed' })
    const [first, second] = await db.select().from(schema.complianceExports)
    const age = (row: typeof first, from: number) => db.update(schema.complianceExports).set({ createdAt: new Date(from), completedAt: new Date(from + 1000) }).where(eq(schema.complianceExports.id, row.id))
    await age(second, asked + 86400_000 / 2)
    await runCron()
    expect(await deletionStatuses()).toEqual(['completed'])
    await age(first, asked)
    const send = pay(id, { at: asked + seconds * 60_000 })
    if (before === 'noted') {
      H.refund.mockRejectedValueOnce(new Error('Stripe is down'))
      expect((await send()).status).toBe(500)
    }
    await runCron()
    expect(await deletionStatuses()).toEqual([])
    for (let i = 0; i < 2; i++) expect([(await send()).status, status(`sub_new_${id}`), paidAndRefunded(id)]).toEqual([200, 'canceled', [PRICE, refunded]])
    expect(H.keys.size).toBe(refunded ? 1 : 0)
  })

  // Stripe gives the time in whole seconds, and the request has a fraction.
  it.each([['the second before the request', -1, 0], ['the second of the request', 0, PRICE], ['the second after the request', 1, PRICE]])('that is completed in %s: given back is what the rule says', async (_when, seconds, refunded) => {
    const id = await start()
    H.open.mockResolvedValue({ data: [], has_more: false })
    await deleteDeveloper(deleteRequest())
    const second = Math.floor(Date.now() / 1000) - 60
    for (const part of ['000', '001', '500', '999']) {
      await db.update(schema.complianceExports).set({ createdAt: new Date(`${new Date(second * 1000).toISOString().slice(0, -4)}${part}Z`) })
      await pay(id, { at: (second + seconds) * 1000 })()
      expect(paidAndRefunded(id)).toEqual([PRICE, refunded])
      H.keys.clear()
      await db.delete(schema.processedWebhookEvents)
    }
  })

  describe('that is completed after the deletion was asked for, with a bank debit that is still on its way', () => {
    /** The money arrives. Gives a function that sends the event of that. */
    const arrives = (id: string) => {
      H.payments.set(`pi_in_${id}`, { paid: PRICE, refunded: 0 })
      return () => sendEvent(`evt_paid_${id}`, 'invoice.paid', { id: `in_${id}` })
    }
    const completed = async () => {
      const id = await start()
      H.open.mockResolvedValue({ data: [], has_more: false })
      await deleteDeveloper(deleteRequest())
      return { id, send: pay(id, { isPaid: false }) }
    }

    it('is given back once when it arrives, however often Stripe says so', async () => {
      const { id, send } = await completed()
      expect([(await send()).status, status(`sub_new_${id}`), H.refund.mock.calls.length]).toEqual([200, 'canceled', 0])
      const paid = arrives(id)
      for (let i = 0; i < 2; i++) expect([(await paid()).status, paidAndRefunded(id)]).toEqual([200, [PRICE, PRICE]])
      expect([H.keys.size, vi.mocked(logger.error).mock.calls]).toEqual([1, []])
    })
    it('is given back if it arrives before the checkout event is handled', async () => {
      const { id, send } = await completed()
      const paid = arrives(id)
      expect([(await paid()).status, H.refund.mock.calls.length]).toEqual([200, 0]) // nothing says yet that it is due
      await send()
      expect(paidAndRefunded(id)).toEqual([PRICE, PRICE])
    })
    it('is given back if it arrives while the checkout event looks at the invoice', async () => {
      const { id, send } = await completed()
      H.invoice.mockImplementationOnce(async (invoiceId) => {
        const before = { id: invoiceId, payment_intent: `pi_${invoiceId}`, status: 'open', amount_paid: 0 }
        expect((await arrives(id)()).status).toBe(200)
        return before
      })
      await send()
      expect(paidAndRefunded(id)).toEqual([PRICE, PRICE])
    })
    it.each([
      ['Stripe fails to refund it at first', () => void H.refund.mockRejectedValueOnce(new Error('Stripe is down'))],
      ['the answer to the refund is lost', () => void H.refund.mockImplementationOnce(async (...args) => Promise.reject([await REFUND(...args), new Error('no answer')][1]))],
      ['the invoice cannot be read at first', () => void H.invoice.mockRejectedValueOnce(new Error('Stripe is down'))],
    ])('is given back once when Stripe sends the event again, if %s', async (_case, arrange) => {
      const { id, send } = await completed()
      await send()
      const paid = arrives(id)
      arrange()
      expect([(await paid()).status, (await paid()).status, paidAndRefunded(id)]).toEqual([500, 200, [PRICE, PRICE]])
    })
    it('is given back when Stripe sends the event again, if the server stopped before that', async () => {
      const { id, send } = await completed()
      await send()
      const paid = arrives(id)
      await db.insert(schema.processedWebhookEvents).values({ eventId: `evt_paid_${id}`, eventType: 'invoice.paid' })
      expect([(await paid()).status, paidAndRefunded(id)]).toEqual([200, [PRICE, PRICE]])
    })
  })

  describe('whose refund', () => {
    const late = async (status: string) => {
      const id = await start()
      H.open.mockResolvedValue({ data: [], has_more: false })
      await deleteDeveloper(deleteRequest())
      H.refund.mockImplementationOnce(async (...args) => Object.assign(await REFUND(...args), { status }))
      const send = pay(id)
      for (let i = 0; i < 2; i++) expect((await send()).status).toBe(200)
      expect([paidAndRefunded(id), H.keys.size]).toEqual([[PRICE, PRICE], 1])
      return { refundId: `re_pi_in_${id}`, invoiceId: `in_${id}`, status }
    }
    it('is still on its way when Stripe answers, and fails later: a person is told, and no second one is made', async () => {
      const { refundId, ...asked } = await late('pending')
      expect(logger.warn).toHaveBeenCalledWith('billing.account_deletion.late_checkout_refunded', { refundId, ...asked })
      expect(logger.error).not.toHaveBeenCalled()
      const calls = H.refund.mock.calls.length
      expect((await sendEvent('evt_failed', 'refund.failed', { id: refundId, payment_intent: 'pi_1', failure_reason: 'lost_or_stolen_card' })).status).toBe(200)
      expect(logger.error).toHaveBeenCalledWith('stripe.webhook.refund_failed', { refundId, paymentIntentId: 'pi_1', reason: 'lost_or_stolen_card' })
      expect(H.refund.mock.calls.length).toBe(calls)
    })
    it.each(['failed', 'canceled', 'requires_action'])('is %s in the answer: a person is told, and it is not logged as refunded', async (status) => {
      const refund = await late(status)
      expect(logger.error).toHaveBeenCalledWith('billing.account_deletion.refund_by_hand', refund)
      expect(logger.warn).not.toHaveBeenCalledWith('billing.account_deletion.late_checkout_refunded', expect.anything())
    })
  })

  it('that Stripe makes only after we stopped waiting, and after the deletion: nobody gets its address, and if it were paid, it is cancelled and refunded', async () => {
    H.checkout.mockRejectedValueOnce(Object.assign(new Error('Request timed out'), { type: 'StripeConnectionError' }))
    const res = await subscribe(new NextRequest(url, { method: 'POST', body: JSON.stringify({ plan: 'scale' }) }))
    expect([res.status, 'checkoutUrl' in (await res.json())]).toEqual([500, false])
    expect((await deleteDeveloper(deleteRequest())).status).toBe(200)
    await expectWiped()
    const { id } = await CHECKOUT({ customer: 'cus_1', mode: 'subscription', metadata: { developerId: DEV, plan: 'scale' } })
    expect([(await pay(id)()).status, status(`sub_new_${id}`), paidAndRefunded(id)]).toEqual([200, 'canceled', [PRICE, PRICE]])
    await expectWiped()
  })

  it('that took money is given back however long ago the notes about it were made: the clean-up job leaves them', async () => {
    const id = await start()
    H.open.mockResolvedValue({ data: [], has_more: false })
    await deleteDeveloper(deleteRequest())
    await pay(id, { isPaid: false })()
    await db.update(schema.complianceExports).set({ createdAt: new Date(Date.now() - 800 * 86400_000), completedAt: new Date(Date.now() - 800 * 86400_000) })
    await runCron()
    await db.update(schema.processedWebhookEvents).set({ processedAt: new Date(Date.now() - 800 * 86400_000) })
    const notes = () => db.select().from(schema.processedWebhookEvents).orderBy(schema.processedWebhookEvents.eventId)
    const before = await notes()
    expect(before.map((n) => n.eventType)).toEqual(expect.arrayContaining(['plan.customer', 'plan.deletion_asked', 'plan.refund_due']))
    await runCron()
    expect([await deletionStatuses(), await notes()]).toEqual([[], before])
    H.payments.set(`pi_in_${id}`, { paid: PRICE, refunded: 0 })
    expect([(await sendEvent('evt_paid', 'invoice.paid', { id: `in_${id}` })).status, paidAndRefunded(id)]).toEqual([200, [PRICE, PRICE]])
    const other = await CHECKOUT({ customer: 'cus_1', mode: 'subscription', metadata: { developerId: DEV, plan: 'scale' } })
    expect([(await pay(other.id)()).status, paidAndRefunded(other.id)]).toEqual([200, [PRICE, PRICE]])
  })

  it('whose payment belongs to an account that stays is never given back', async () => {
    const id = await start()
    await pay(id)()
    expect([(await sendEvent('evt_paid', 'invoice.paid', { id: `in_${id}` })).status, H.invoice.mock.calls.length, paidAndRefunded(id)]).toEqual([200, 0, [PRICE, 0]])
  })
})

describe('late Stripe events', () => {
  it('subscription.updated changes a live account but not a deleted one', async () => {
    await seed()
    addSub('sub_1')
    await db.update(schema.developers).set({ tier: 'builder' })
    expect([(await updated('evt_live')).status, (await developer()).tier]).toEqual([200, 'scale'])
    await deleteDeveloper(deleteRequest())
    expect((await updated('evt_late')).status).toBe(200)
    await expectWiped()
  })

  it('a checkout completed after the deletion is cancelled; a Stripe error leaves the event for a replay', async () => {
    await seed({ stripeSubscriptionId: null })
    await deleteDeveloper(deleteRequest())
    addSub('sub_late')
    H.cancel.mockRejectedValueOnce(new Error('Stripe is down'))
    expect([(await checkoutCompleted('evt_checkout', 'sub_late')).status, status('sub_late')]).toEqual([500, 'active'])
    expect([(await checkoutCompleted('evt_checkout', 'sub_late')).status, status('sub_late')]).toEqual([200, 'canceled'])
    await expectWiped()
  })

  it.each([['completed', 200], ['failed', 500]])('a checkout is cancelled when Stripe sends it again, if the server stopped before that: the deletion is %s', async (deletion, answer) => {
    await seed({ stripeSubscriptionId: null })
    if (answer === 500) H.deleteLogin.mockRejectedValueOnce(new Error('login service is down'))
    expect([(await deleteDeveloper(deleteRequest())).status, await deletionStatuses()]).toEqual([answer, [deletion]])
    for (const id of ['sub_a', 'sub_b']) addSub(id)
    const events = async () => (await db.select().from(schema.processedWebhookEvents)).map((e) => e.eventId)
    // It stops before anything but the event is written down, and for the other one just before the first call to Stripe.
    await db.insert(schema.processedWebhookEvents).values({ eventId: 'evt_a', eventType: 'checkout.session.completed' })
    H.retrieve.mockImplementationOnce(async () => {
      expect(await events()).toEqual(['evt_a', 'evt_b', `plan-customer:${DEV}:cus_1`])
      for (const id of ['a', 'b']) expect([(await checkoutCompleted(`evt_${id}`, `sub_${id}`)).status, status(`sub_${id}`)]).toEqual([200, 'canceled'])
      throw new Error('stopped')
    })
    await checkoutCompleted('evt_b', 'sub_b')
    expect(H.cancel).toHaveBeenCalledTimes(2)
  })

  it('an event of a live account that comes again changes nothing', async () => {
    await seed()
    for (const tier of ['scale', 'builder'] as const) {
      expect((await checkoutCompleted('evt_live', 'sub_1')).status).toBe(200)
      expect((await developer()).tier).toBe(tier)
      await db.update(schema.developers).set({ tier: 'builder' })
    }
  })

  it('a checkout activates a live account, and one for an unknown developer is left alone', async () => {
    await seed({ stripeSubscriptionId: null })
    addSub('sub_1')
    addSub('sub_other')
    await checkoutCompleted('evt_live', 'sub_1')
    await checkoutCompleted('evt_other', 'sub_other', '00000000-0000-0000-0000-0000000000ff')
    expect(await developer()).toMatchObject({ tier: 'scale', stripeSubscriptionId: 'sub_1' })
    expect(H.cancel).not.toHaveBeenCalled()
  })
})
