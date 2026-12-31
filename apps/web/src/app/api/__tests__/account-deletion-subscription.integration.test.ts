/**
 * Deleting an account ends its plan subscription at Stripe.
 *
 * Runs the real account routes, the data-retention cron, the billing webhook and
 * change-plan on pglite. Stripe is a small in-memory stand-in; the login service,
 * rate limiting, email, audit and logging are mocked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { eq } from 'drizzle-orm'
import { NextRequest } from 'next/server'

const { pushSchema } = createRequire(import.meta.url)('drizzle-kit/api') as typeof import('drizzle-kit/api')

const H = vi.hoisted(() => {
  process.env.STRIPE_PRICE_SCALE = 'price_scale_test' // read when change-plan is loaded
  const missing = () => Object.assign(new Error('No such object'), { code: 'resource_missing' })
  const subs = new Map<string, { id: string; customer: string; status: string }>()
  const get = (id: string) => {
    const sub = subs.get(id)
    if (!sub) throw missing()
    return sub
  }
  const list = vi.fn((params: { customer: string }) => ({
    async *[Symbol.asyncIterator]() {
      const found = [...subs.values()].filter((s) => s.customer === params.customer)
      if (found.length === 0) throw missing()
      yield* found
    },
  }))
  const retrieve = vi.fn(async (id: string) => ({ ...get(id), items: { data: [{ id: 'si_1' }] } }))
  const cancel = vi.fn(async (id: string) => {
    const sub = get(id)
    if (sub.status === 'canceled') throw missing()
    sub.status = 'canceled'
    return sub
  })
  const update = vi.fn(async (_id: string) => ({}))
  const stripe = {
    subscriptions: { list, retrieve, cancel, update },
    webhooks: { constructEvent: (body: string) => JSON.parse(body) },
  }
  return { db: null as unknown, subs, list, retrieve, cancel, update, getStripeClient: vi.fn(() => stripe), deleteLogin: vi.fn() }
})

vi.mock('@/lib/db', () => ({
  get db() {
    return H.db
  },
}))
vi.mock('@/lib/rails', () => ({ getStripeClient: H.getStripeClient }))
vi.mock('@/lib/supabase/admin', () => ({ deleteSupabaseAuthUser: H.deleteLogin }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/audit', () => ({ writeAuditLog: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications', () => ({ sendNotificationEmail: vi.fn(async () => {}) }))
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => 'ok' }))
vi.mock('@/lib/email', () => {
  const template = () => ({ subject: 's', html: 'h' })
  return {
    sendEmail: vi.fn(async () => true),
    accountDeletedEmail: template,
    planChangedEmail: template,
    creditPurchaseConfirmationEmail: template,
    autoRefillConfirmationEmail: template,
    paymentFailedEmail: template,
  }
})
vi.mock('@/lib/env', () => ({
  getStripeWebhookSecret: () => 'whsec_fake',
  isLedgerPayerAnonymizeEnabled: () => false,
}))
vi.mock('@/lib/rate-limit', () => ({
  authLimiter: {},
  apiLimiter: {},
  sdkLimiter: {},
  checkRateLimit: async () => ({ success: true }),
  getClientIp: () => '203.0.113.9',
}))
vi.mock('@/lib/middleware/auth', () => ({
  requireDeveloper: async () => ({ id: DEV, email: 'person@example.com' }),
}))
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({
    auth: {
      getUser: async () => ({
        data: { user: { id: LOGIN, email: 'person@example.com', identities: [{ provider: 'github' }] } },
      }),
      mfa: { listFactors: async () => ({ data: { totp: [] }, error: null }) },
    },
  }),
}))

import { DELETE as deleteDeveloper } from '@/app/api/dashboard/developer/account/route'
import { DELETE as deleteConsumer } from '@/app/api/consumer/account/route'
import { GET as retentionCron } from '@/app/api/cron/data-retention/route'
import { POST as billingWebhook } from '@/app/api/billing/webhook/route'
import { POST as changePlan } from '@/app/api/billing/change-plan/route'
import * as schema from '@/lib/db/schema'

const DEV = '00000000-0000-0000-0000-0000000000a1'
const CONSUMER = '00000000-0000-0000-0000-0000000000b1'
const TOOL = '00000000-0000-0000-0000-0000000000c1'
const LOGIN = 'login-1'

let pg: PGlite
let db: ReturnType<typeof drizzle>

beforeAll(async () => {
  pg = new PGlite()
  db = drizzle(pg, { schema })
  await (await pushSchema(schema as Record<string, unknown>, db as never)).apply()
  H.db = db
}, 60_000)

afterAll(async () => {
  await pg.close()
})

beforeEach(async () => {
  vi.clearAllMocks()
  H.deleteLogin.mockReset().mockResolvedValue(undefined)
  H.subs.clear()
  await pg.exec('TRUNCATE developers, consumers, tools, compliance_exports, processed_webhook_events CASCADE')
})

const url = 'http://localhost/api/test'
const deleteRequest = () =>
  new NextRequest(url, {
    method: 'DELETE',
    headers: { 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ confirm: 'DELETE' }),
  })
const runCron = () => retentionCron(new NextRequest(url))
const sendEvent = (id: string, type: string, object: Record<string, unknown>) =>
  billingWebhook(
    new NextRequest(url, {
      method: 'POST',
      headers: { 'stripe-signature': 'sig' },
      body: JSON.stringify({ id, type, data: { object } }),
    }),
  )
const checkoutCompleted = (eventId: string, subscription: string, developerId = DEV) =>
  sendEvent(eventId, 'checkout.session.completed', {
    id: 'cs_1', mode: 'subscription', subscription, metadata: { developerId, plan: 'scale' },
  })

const addSub = (id: string, status = 'active') => H.subs.set(id, { id, customer: 'cus_1', status })
const status = (id: string) => H.subs.get(id)?.status

/** One person: a paying developer with a tool, and the buyer account with the same login. */
async function seed(ids: { stripeCustomerId?: string | null; stripeSubscriptionId?: string | null } = {}) {
  await db.insert(schema.developers).values({
    id: DEV, email: 'person@example.com', supabaseUserId: LOGIN, tier: 'scale',
    stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1', ...ids,
  })
  await db.insert(schema.consumers).values({ id: CONSUMER, email: 'person@example.com', supabaseUserId: LOGIN })
  await db.insert(schema.tools).values({ id: TOOL, developerId: DEV, name: 'Tool', slug: 'tool', status: 'active' })
}

const developer = async () => (await db.select().from(schema.developers).where(eq(schema.developers.id, DEV)))[0]
const toolStatus = async () => (await db.select().from(schema.tools))[0].status
const deletionStatuses = async () => (await db.select().from(schema.complianceExports)).map((r) => r.status)

async function expectWiped() {
  expect(await developer()).toMatchObject({
    email: `deleted-${DEV}@deleted.settlegrid.ai`,
    supabaseUserId: null, stripeCustomerId: null, stripeSubscriptionId: null, tier: 'standard',
  })
}

describe('account deletion ends the plan subscription', () => {
  it.each([
    ['developer', deleteDeveloper],
    ['buyer', deleteConsumer],
  ])('from the %s account: cancelled before the login, the tools or the row change', async (_door, route) => {
    await seed()
    addSub('sub_1')
    const cancel = H.cancel.getMockImplementation()!
    let before: unknown
    H.cancel.mockImplementationOnce(async (id) => {
      const row = await developer()
      before = {
        email: row.email, subscription: row.stripeSubscriptionId,
        tool: await toolStatus(), loginRemoved: H.deleteLogin.mock.calls.length > 0,
      }
      return cancel(id)
    })

    const res = await route(deleteRequest())

    expect(res.status).toBe(200)
    expect(status('sub_1')).toBe('canceled')
    expect(before).toEqual({ email: 'person@example.com', subscription: 'sub_1', tool: 'active', loginRemoved: false })
    expect(H.deleteLogin).toHaveBeenCalledWith(LOGIN)
    await expectWiped()
  })

  it('finds a subscription whose id was never stored, and leaves ended ones alone', async () => {
    await seed({ stripeSubscriptionId: null })
    addSub('sub_unknown', 'past_due')
    addSub('sub_expired', 'incomplete_expired')

    expect((await deleteDeveloper(deleteRequest())).status).toBe(200)

    expect(status('sub_unknown')).toBe('canceled')
    expect(H.cancel.mock.calls.map(([id]) => id)).toEqual(['sub_unknown'])
    await expectWiped()
  })

  it('cancels by the stored id when the customer id is not known', async () => {
    await seed({ stripeCustomerId: null })
    addSub('sub_1')

    expect((await deleteDeveloper(deleteRequest())).status).toBe(200)

    expect(status('sub_1')).toBe('canceled')
    await expectWiped()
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

    expect((await deleteDeveloper(deleteRequest())).status).toBe(200)

    expect(H.list).toHaveBeenCalled()
    await expectWiped()
  })

  it('does not call Stripe for an account without Stripe ids', async () => {
    await seed({ stripeCustomerId: null, stripeSubscriptionId: null })

    expect((await deleteDeveloper(deleteRequest())).status).toBe(200)

    expect(H.getStripeClient).not.toHaveBeenCalled()
    await expectWiped()
  })
})

describe('when a step fails', () => {
  it.each([
    ['listing', () => H.list.mockImplementationOnce(() => { throw new Error('Stripe is down') })],
    ['cancelling', () => H.cancel.mockRejectedValueOnce(new Error('Stripe is down'))],
  ])('%s at Stripe: nothing is wiped, the login still works, and the cron finishes it', async (_call, breakStripe) => {
    await seed()
    addSub('sub_1')
    breakStripe()

    expect((await deleteDeveloper(deleteRequest())).status).toBe(500)

    expect(await deletionStatuses()).toEqual(['failed'])
    expect(await developer()).toMatchObject({
      email: 'person@example.com', supabaseUserId: LOGIN,
      stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1',
    })
    expect(await toolStatus()).toBe('active')
    expect(H.deleteLogin).not.toHaveBeenCalled()

    expect((await runCron()).status).toBe(200)

    expect(await deletionStatuses()).toEqual(['completed'])
    expect(status('sub_1')).toBe('canceled')
    await expectWiped()
  })

  it('after the cancellation: the retry finishes without cancelling again', async () => {
    await seed()
    addSub('sub_1')
    H.deleteLogin.mockRejectedValueOnce(new Error('login service is down'))

    expect((await deleteDeveloper(deleteRequest())).status).toBe(500)
    expect(status('sub_1')).toBe('canceled')
    expect(await deletionStatuses()).toEqual(['failed'])

    await runCron()

    expect(H.cancel).toHaveBeenCalledTimes(1)
    expect(await deletionStatuses()).toEqual(['completed'])
    await expectWiped()
  })
})

describe('other requests at the same time', () => {
  it('a checkout that completes during the deletion is not wiped uncancelled', async () => {
    await seed({ stripeSubscriptionId: null })
    H.deleteLogin.mockImplementationOnce(async () => {
      addSub('sub_new')
      await checkoutCompleted('evt_during', 'sub_new')
    })

    expect((await deleteDeveloper(deleteRequest())).status).toBe(500)
    expect((await developer()).stripeSubscriptionId).toBe('sub_new')

    await runCron()

    expect(status('sub_new')).toBe('canceled')
    expect(await deletionStatuses()).toEqual(['completed'])
    await expectWiped()
  })

  it('a request and the cron retry at the same time both end well', async () => {
    await seed()
    addSub('sub_1')
    await db.insert(schema.complianceExports).values({
      requestType: 'data-deletion', entityType: 'provider', entityId: DEV, status: 'failed',
    })
    const cancel = H.cancel.getMockImplementation()!
    H.cancel.mockImplementationOnce(async (id) => {
      await runCron() // finishes the whole deletion while the request waits for Stripe
      return cancel(id)
    })

    expect((await deleteDeveloper(deleteRequest())).status).toBe(200)

    expect(H.cancel).toHaveBeenCalledTimes(2)
    expect(await deletionStatuses()).toEqual(['completed', 'completed'])
    await expectWiped()
  })

  it('a plan change that is still running does not bring the paid tier back', async () => {
    await seed()
    await db.update(schema.developers).set({ tier: 'builder' })
    addSub('sub_1')
    H.update.mockImplementationOnce(async () => {
      expect((await deleteDeveloper(deleteRequest())).status).toBe(200)
      return {}
    })

    await changePlan(new NextRequest(url, { method: 'POST', body: JSON.stringify({ plan: 'scale' }) }))

    expect(H.update).toHaveBeenCalledTimes(1)
    await expectWiped()
  })
})

describe('late Stripe events', () => {
  const updated = (eventId: string) =>
    sendEvent(eventId, 'customer.subscription.updated', {
      id: 'sub_1', status: 'active', metadata: { developerId: DEV, plan: 'scale' },
    })

  it('subscription.updated changes a live account but not a deleted one', async () => {
    await seed()
    addSub('sub_1')
    await db.update(schema.developers).set({ tier: 'builder' })
    expect((await updated('evt_live')).status).toBe(200)
    expect((await developer()).tier).toBe('scale')

    await deleteDeveloper(deleteRequest())
    expect((await updated('evt_late')).status).toBe(200)

    await expectWiped()
  })

  it('a checkout completed after the deletion is cancelled; a Stripe error leaves the event for a replay', async () => {
    await seed({ stripeSubscriptionId: null })
    await deleteDeveloper(deleteRequest())
    addSub('sub_late')
    H.cancel.mockRejectedValueOnce(new Error('Stripe is down'))

    expect((await checkoutCompleted('evt_checkout', 'sub_late')).status).toBe(500)
    expect(status('sub_late')).toBe('active')
    expect((await checkoutCompleted('evt_checkout', 'sub_late')).status).toBe(200)

    expect(status('sub_late')).toBe('canceled')
    await expectWiped()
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
