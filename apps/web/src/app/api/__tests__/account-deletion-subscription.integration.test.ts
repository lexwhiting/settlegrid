/**
 * Deleting an account ends its plan subscription at Stripe.
 *
 * Runs the real account routes, data-retention cron, billing webhook, change-plan and subscribe on pglite, with the schema's
 * tables. Stripe is a small in-memory stand-in; the login service, rate limiting, email, audit and logging are mocked.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { eq, is, SQL } from 'drizzle-orm'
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
  const checkout = vi.fn(async () => ({ id: 'cs_1', url: 'https://checkout.example' }))
  const stripe = { customers: { create: customer, update: customer }, checkout: { sessions: { create: checkout } }, subscriptions: { list, retrieve, search, cancel, update }, webhooks: { constructEvent: (body: string) => JSON.parse(body) } }
  return { db: null as unknown, customer, checkout, subs, list, retrieve, search, cancel, update, getStripeClient: vi.fn(() => stripe), deleteLogin: vi.fn() }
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

const DEV = '00000000-0000-0000-0000-0000000000a1'
const [CONSUMER, TOOL, LOGIN] = ['00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000c1', 'login-1']

const [LIST, UPDATE, CANCEL, RETRIEVE, SEARCH] = [H.list.getMockImplementation()!, H.update.getMockImplementation()!, H.cancel.getMockImplementation()!, H.retrieve.getMockImplementation()!, H.search.getMockImplementation()!]

let pg: PGlite
let db: ReturnType<typeof drizzle>
const queries: string[] = []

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
  pg = new PGlite()
  db = drizzle(pg, { schema, logger: { logQuery: (query) => void queries.push(query) } })
  await pg.exec(tablesSql())
  H.db = db
}, 60_000)

afterAll(() => pg.close())

beforeEach(async () => {
  vi.clearAllMocks()
  H.deleteLogin.mockReset().mockResolvedValue(undefined)
  H.subs.clear()
  stripeAnswers()
  await pg.exec('TRUNCATE developers, consumers, tools, compliance_exports, processed_webhook_events CASCADE')
})

/** At once, and after a failure or delay. */
function stripeAnswers() {
  for (const [mock, answer] of [[H.list, LIST], [H.cancel, CANCEL], [H.retrieve, RETRIEVE], [H.search, SEARCH]] as [Mock, Mock][]) mock.mockReset().mockImplementation(answer)
}

const url = 'http://localhost/api/test'
const deleteRequest = () => new NextRequest(url, { method: 'DELETE', headers: { 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ confirm: 'DELETE' }) })
const runCron = () => retentionCron(new NextRequest(url))
const sendEvent = (id: string, type: string, object: Record<string, unknown>) =>
  billingWebhook(new NextRequest(url, { method: 'POST', headers: { 'stripe-signature': 'sig' }, body: JSON.stringify({ id, type, data: { object } }) }))
const checkoutCompleted = (eventId: string, subscription: string, developerId = DEV) =>
  sendEvent(eventId, 'checkout.session.completed', { id: 'cs_1', mode: 'subscription', subscription, metadata: { developerId, plan: 'scale' } })

const addSub = (id: string, status = 'active', customer = 'cus_1') => H.subs.set(id, { id, customer, status, developer: DEV })
const status = (id: string) => H.subs.get(id)?.status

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

  it('finds a subscription of another customer that an older checkout has replaced in the row, and that no search shows yet', async () => {
    await seed()
    addSub('sub_1', 'canceled')
    addSub('sub_new', 'active', 'cus_2')
    for (const id of ['sub_new', 'sub_1']) expect((await checkoutCompleted(`evt_${id}`, id)).status).toBe(200)
    expect([(await developer()).stripeSubscriptionId, status('sub_new')]).toEqual(['sub_1', 'active'])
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
    for (const mock of [H.list, H.cancel, H.retrieve, H.search] as Mock[]) {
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

  it('the wipe, and an event, lock the account before the statement that reads what was written down', async () => {
    await seed()
    addSub('sub_1')
    await deleteDeveloper(deleteRequest())
    queries.length = 0
    await checkoutCompleted('evt_late', 'sub_1')
    await db.update(schema.complianceExports).set({ status: 'failed' })
    await db.update(schema.developers).set({ email: 'person@example.com' })
    await runCron()
    const steps = queries.flatMap((q) => (q.endsWith('for update') ? [q.includes('processed_webhook_events') ? 'both' : 'lock'] : q.includes('split_part') ? ['read'] : []))
    expect(steps).toEqual(['lock', 'read', 'read', 'lock', 'read']) // the event, then the start of the deletion and its wipe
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

describe('late Stripe events', () => {
  const updated = (eventId: string) => sendEvent(eventId, 'customer.subscription.updated', { id: 'sub_1', status: 'active', metadata: { developerId: DEV, plan: 'scale' } })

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
      expect(await events()).toEqual(['evt_a', 'evt_b', `plan-subscription:${DEV}:sub_b`])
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
