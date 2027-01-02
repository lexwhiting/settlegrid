/**
 * Plan subscriptions and account deletion: ends a developer's Stripe subscriptions and open checkouts, gives back what a checkout
 * took after the deletion was asked for, and tells a deleted row from a live one.
 *
 * SERVER-ONLY: reaches Stripe through the shared client in lib/rails.ts.
 */
import { eq, inArray, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { db } from '@/lib/db'
import { complianceExports, developers, processedWebhookEvents } from '@/lib/db/schema'
import { logger } from '@/lib/logger'
import { getStripeClient } from '@/lib/rails'

/** The email a deleted developer row carries. The row itself is kept, so this value is what marks it as deleted. */
export const deletedDeveloperEmail = (developerId: string) => `deleted-${developerId}@deleted.settlegrid.ai`

/**
 * The account is deleted, or its deletion has started. From then on no billing event may change the row: the deletion
 * finds the subscriptions by the Stripe ids in it.
 */
export const isLeaving = (developerId: string) => sql<boolean>`(${developers.email} = ${deletedDeveloperEmail(developerId)}
  OR EXISTS (SELECT 1 FROM compliance_exports c WHERE c.entity_id = ${developerId} AND c.request_type = 'data-deletion' AND c.status <> 'completed'))`

/**
 * Each Stripe customer of the account is written down with the events, under this id: when it is created, and when one of its
 * checkouts is completed. The deletion looks at all of them, also if a later one has replaced it in the row. An account has
 * few, however many subscriptions it had.
 */
const notedId = (developerId: string, customerId = '') => `plan-customer:${developerId}:${customerId}`
export const noteCustomer = (tx: Transaction, developerId: string, customerId: string) =>
  tx.insert(processedWebhookEvents).values({ eventId: notedId(developerId, customerId), source: 'settlegrid', eventType: 'plan.customer' }).onConflictDoNothing()
/** As a column of a select: those that are written down, with commas. */
export const notedCustomers = (developerId: string) => sql<string | null>`(SELECT string_agg(split_part(e.event_id, ':', 3), ',')
  FROM processed_webhook_events e WHERE starts_with(e.event_id, ${notedId(developerId)}))`

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0]
const isRow = (developerId: string) => eq(developers.id, developerId)

/**
 * Locks the row, and then reads the account with a second statement: one that waits for the lock doesn't see what was
 * written down while it waited.
 */
export async function lockAccount(tx: Transaction, developerId: string) {
  await tx.select({ id: developers.id }).from(developers).where(isRow(developerId)).for('update')
  const [account] = await tx
    .select({ isLeaving: isLeaving(developerId), customerId: developers.stripeCustomerId, subscriptionId: developers.stripeSubscriptionId, noted: notedCustomers(developerId) })
    .from(developers)
    .where(isRow(developerId))
  return account
}

/** The customer of a completed plan checkout. Stripe names it in the event. If it doesn't, the subscription has it. */
export async function customerOfCheckout({ customer }: Stripe.Checkout.Session, subscriptionId: string): Promise<string | null> {
  if (customer) return typeof customer === 'string' ? customer : customer.id
  const found = await stripeCalls(CALL_MS)((options) => getStripeClient().subscriptions.retrieve(subscriptionId, {}, options))
  return customersOf([found])[0] ?? null
}

/**
 * Writes the customer, if there is one, down, and changes the row unless the account is being deleted, or is deleted.
 * Both with the row locked, so it waits for a wipe that is running, and a deletion that was asked for while it waited counts.
 */
export async function changeRowIfStaying(developerId: string, customerId: string | null, change: (tx: Transaction) => Promise<unknown>): Promise<'active' | 'leaving' | 'unknown'> {
  return db.transaction(async (tx) => {
    const account = await lockAccount(tx, developerId)
    if (!account) return 'unknown'
    if (customerId) await noteCustomer(tx, developerId, customerId)
    if (account.isLeaving) return 'leaving'
    await change(tx)
    return 'active'
  })
}

/**
 * As a column of a select: waits for a plan change of this account that is under way. The deletion asks for it once it is
 * on record. So each plan change is done before the deletion looks at Stripe, or is refused. It's a lock of its own,
 * because sales write to the developer's row in the meantime.
 */
export const afterPlanChange = (developerId: string) => sql`pg_advisory_xact_lock(hashtextextended(${`plan-change:${developerId}`}, 0))::text`

/** Runs a plan change, at Stripe and in the row, unless the account is being deleted: then it returns false. */
export async function changePlanIfStaying(developerId: string, change: (tx: Transaction) => Promise<unknown>): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT ${afterPlanChange(developerId)}`)
    const [developer] = await tx.select({ isLeaving: isLeaving(developerId) }).from(developers).where(isRow(developerId))
    if (!developer || developer.isLeaving) return false
    await change(tx)
    return true
  })
}

/** Thrown instead of starting a plan. */
export class AccountClosing extends Error {}

/**
 * Runs one Stripe call for a new plan in the same way, and stores its answer with it. A deletion waits for it, so it gets one
 * attempt of at most 8 seconds.
 */
export async function callIfStaying<T>(developerId: string, call: (options: Stripe.RequestOptions) => Promise<T>, store?: (tx: Transaction, answer: T) => Promise<unknown>): Promise<T> {
  const answers: T[] = []
  const isCalled = await changePlanIfStaying(developerId, async (tx) => {
    answers.push(await call({ timeout: CALL_MS, maxNetworkRetries: 0 }))
    await store?.(tx, answers[0])
  })
  if (!isCalled) throw new AccountClosing()
  return answers[0]
}

/**
 * Whether the event is a completed plan checkout of an account that is deleted, or being deleted, or the payment of one that is
 * to be given back. Then it is handled again each time it comes: the server can stop after it noted the event and before it
 * cancelled the subscription or made the refund, and Stripe sends an event again that got no answer.
 */
export async function isForLeaving(event: Stripe.Event): Promise<boolean> {
  if (event.type === 'invoice.paid') return isRefundDue(event.data.object.id)
  const session = event.type === 'checkout.session.completed' ? event.data.object : undefined
  const developerId = session?.mode === 'subscription' && session.metadata?.developerId
  if (!developerId) return false
  const [developer] = await db.select({ isLeaving: isLeaving(developerId) }).from(developers).where(isRow(developerId))
  return developer?.isLeaving === true
}

/**
 * The account routes have 60 seconds for the whole deletion. Ending the subscriptions gets this much of it, and a plan
 * change before it and the last look before the wipe as much as one call each. The rest is for removing the login and
 * wiping the data, or for recording that the deletion failed.
 */
const BUDGET_MS = 25_000
const CALL_MS = 8_000
/** So many calls at a time. Stripe refuses calls above a rate, which is shared with everything else that we ask it. */
const AT_ONCE = 10
const FIRST_WAIT_MS = 250
const isRateLimited = (err: unknown) => (err as { statusCode?: unknown } | null)?.statusCode === 429

/** Every status of a subscription that has not ended. */
const RUNNING = ['active', 'trialing', 'past_due', 'unpaid', 'paused', 'incomplete'] as const
const runningIn = (found: Found) => found.flatMap((s) => (s && s.status !== 'canceled' && s.status !== 'incomplete_expired' ? [s.id] : []))

/**
 * Gives a function that runs Stripe calls, a few at a time, until the time is up, and then throws. One that Stripe refuses
 * because there are too many is made again, later each time. An object Stripe no longer has gives null, any other error is thrown.
 */
function stripeCalls(budgetMs: number) {
  const deadline = Date.now() + budgetMs
  const waiting: (() => void)[] = []
  let free = AT_ONCE
  const attempt = async <T>(call: (options: Stripe.RequestOptions) => Promise<T>): Promise<T | null> => {
    const timeout = Math.min(CALL_MS, deadline - Date.now())
    if (timeout <= 0) throw new Error('No time left to end the subscriptions; a retry ends the others')
    let timer: ReturnType<typeof setTimeout> | undefined
    // Stripe's timeout is for one attempt, this one for the call with its retry.
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Stripe took too long to answer')), timeout)
    })
    try {
      return await Promise.race([call({ timeout, maxNetworkRetries: 1 }), late])
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'resource_missing') return null
      throw err
    } finally {
      clearTimeout(timer)
    }
  }
  return async <T>(call: (options: Stripe.RequestOptions) => Promise<T>): Promise<T | null> => {
    if (free > 0) free--
    else await new Promise<void>((next) => waiting.push(next))
    try {
      for (let wait = FIRST_WAIT_MS; ; wait *= 2) {
        try {
          return await attempt(call)
        } catch (err) {
          if (!isRateLimited(err) || Date.now() + wait >= deadline) throw err
          await new Promise((resolve) => setTimeout(resolve, wait))
        }
      }
    } finally {
      const next = waiting.shift()
      if (next) next()
      else free++
    }
  }
}

type Run = ReturnType<typeof stripeCalls>
type Found = (Stripe.Subscription | null)[]
type Owned = ({ customer: Stripe.Subscription['customer'] | null } | null)[]
/** `noted`: what `notedCustomers` gives. */
type Account = { developerId: string; customerId?: string | null; subscriptionId?: string | null; noted?: string | null }

/**
 * The subscriptions with our developer id, all or those of one status, page by page. Throws if Stripe doesn't give a page
 * in time. A search can miss one of the last minutes, and show an older status.
 */
async function* searchOurs(developerId: string, run: Run, status?: string) {
  const query = `${status ? `status:'${status}' AND ` : ''}metadata['developerId']:'${developerId}'`
  let page: string | null | undefined
  do {
    const answer = await run((options) => getStripeClient().subscriptions.search({ query, limit: 100, page: page ?? undefined }, options))
    if (!answer || (answer.has_more && !answer.next_page)) throw new Error('Stripe did not give every subscription of this account')
    yield answer.data
    page = answer.has_more ? answer.next_page : null
  } while (page)
}

/** The stored one. */
async function retrieveStored({ subscriptionId }: Account, run: Run): Promise<Found> {
  return subscriptionId ? [await run((options) => getStripeClient().subscriptions.retrieve(subscriptionId, {}, options))] : []
}

/** The customers of these subscriptions and checkouts, ended or not, and those we know: the stored one, and the ones that are written down. */
function customersOf(found: Owned, { customerId, noted }: Partial<Account> = {}): string[] {
  const owners = found.map((s) => (typeof s?.customer === 'string' ? s.customer : s?.customer?.id))
  return [...new Set([customerId, ...(noted?.split(',') ?? []), ...owners])].filter((id) => typeof id === 'string')
}

/** Of each customer, the running ones of the first page that has any. Stripe leaves out cancelled ones, but not those that expired. */
async function listRunning(customers: string[], run: Run): Promise<string[]> {
  const found = customers.map(async (customer) => {
    for (let after: string | undefined; ; ) {
      const page = await run((options) => getStripeClient().subscriptions.list({ customer, limit: 100, starting_after: after }, options))
      const ids = runningIn(page?.data ?? [])
      if (ids.length > 0 || !page?.has_more) return ids
      after = page.data[page.data.length - 1].id
    }
  })
  return (await Promise.all(found)).flat()
}

/** A checkout can be paid for 24 hours at most, and a search at Stripe shows a subscription some minutes after that. */
const CHECKOUTS_SINCE_S = 25 * 3600

/**
 * The plan checkouts of this account from that time, paid or not. Each names its customer, also one that nothing else leads
 * to. So these are read from all checkouts that Stripe has from that time: it can't list them by our developer id.
 */
async function listRecentCheckouts(developerId: string, run: Run): Promise<Stripe.Checkout.Session[]> {
  const ours: Stripe.Checkout.Session[] = []
  const created = { gte: Math.floor(Date.now() / 1000) - CHECKOUTS_SINCE_S }
  for (let after: string | undefined; ; ) {
    const page = await run((options) => getStripeClient().checkout.sessions.list({ created, limit: 100, starting_after: after }, options))
    if (!page) throw new Error('Stripe did not give every checkout of this account')
    ours.push(...page.data.filter((s) => s.mode === 'subscription' && s.metadata?.developerId === developerId))
    if (!page.has_more) return ours
    after = page.data[page.data.length - 1].id
  }
}
const openIn = (checkouts: Stripe.Checkout.Session[]) => checkouts.flatMap(({ id, status }) => (status === 'open' ? [id] : []))

/** Ends a checkout, so that it can't be paid any more. Stripe refuses that for one that is completed or has expired: then it counts as done. */
async function closeCheckout(id: string, run: Run) {
  try {
    await run((options) => getStripeClient().checkout.sessions.expire(id, {}, options))
  } catch (err) {
    const session = await run((options) => getStripeClient().checkout.sessions.retrieve(id, {}, options))
    if (session?.status === 'open') throw err
  }
}

/**
 * Ends every open checkout of this account, and cancels, immediately and without a refund, every subscription that has not
 * ended, until Stripe has none left.
 *
 * Each step cancels what it finds before the next one looks for more: first those we know and all others of their customers
 * and of the stored customer, then the open checkouts, and the subscriptions of their customers, as one can be paid just
 * before, then those that a search shows as running, then the customers of the ended ones, page by page. So a slow or
 * failed search holds up nothing that was found without it, and a retry finds only what is left.
 *
 * Safe to repeat: an ended or missing subscription counts as done. Any other Stripe error, or running out of time, is
 * thrown, so the caller can stop and retry later.
 */
export async function cancelSubscriptions(account: Account): Promise<void> {
  const run = stripeCalls(BUDGET_MS)
  const [cancelled, emptied] = [new Set<string>(), new Set<string>()]
  const cancel = async (ids: string[]) => {
    for (const id of ids) {
      await run((options) => getStripeClient().subscriptions.cancel(id, {}, options))
      cancelled.add(id)
      logger.info('billing.account_deletion.subscription_ended', { subscriptionId: id })
    }
  }
  const empty = async (customers: string[]) => {
    for (let ids = await listRunning(customers, run); ids.length > 0; ids = await listRunning(customers, run)) await cancel(ids)
    customers.forEach((id) => emptied.add(id))
  }
  const cancelWithCustomers = async (found: Found, known?: Account) => {
    await cancel(runningIn(found).filter((id) => !cancelled.has(id))) // a search can be behind
    await empty(customersOf(found, known).filter((id) => !emptied.has(id)))
  }

  const search = Promise.all(RUNNING.map(async (status) => (await searchOurs(account.developerId, run, status).next()).value ?? []))
  const recent = listRecentCheckouts(account.developerId, run)
  for (const work of [search, recent]) work.catch(() => {}) // thrown below, after those we know are cancelled
  await cancelWithCustomers(await retrieveStored(account, run), account)
  const checkouts = await recent
  for (const id of openIn(checkouts)) await closeCheckout(id, run)
  await empty(customersOf(checkouts))
  await cancelWithCustomers((await search).flat())
  for await (const page of searchOurs(account.developerId, run)) await cancelWithCustomers(page)
}

/** Throws if Stripe has a subscription of this account that has not ended, or a checkout that is open, or can't tell in time. */
export async function assertNoSubscriptions(account: Account): Promise<void> {
  const run = stripeCalls(CALL_MS)
  const searchAll = async () => {
    const all: Found = []
    for await (const page of searchOurs(account.developerId, run)) all.push(...page)
    return all
  }
  const [stored, ours, checkouts] = await Promise.all([retrieveStored(account, run), searchAll(), listRecentCheckouts(account.developerId, run)])
  // In this order: one that is paid meanwhile was open before, or has its subscription now.
  const running = await listRunning(customersOf([...stored, ...ours, ...checkouts], account), run)
  const ids = new Set([...runningIn(stored), ...openIn(checkouts), ...running])
  if (ids.size > 0) throw new Error(`Subscriptions or checkouts were added during the deletion: ${[...ids].join(', ')}`)
}

/** When the deletion of this account was asked for, once the request itself is removed. */
const askedId = 'plan-deletion-asked:'
/**
 * The clean-up removes requests after a while. This keeps the time of those for a deletion, in the same transaction, since
 * an event of a checkout can come later.
 */
export const keepRequestTimes = (tx: Transaction, requestIds: string[]) => tx.execute(sql`
  INSERT INTO processed_webhook_events (event_id, source, event_type, processed_at)
  SELECT ${askedId}::text || entity_id, 'settlegrid', 'plan.deletion_asked', min(created_at) FROM compliance_exports
  WHERE ${inArray(complianceExports.id, requestIds)} AND request_type = 'data-deletion' GROUP BY entity_id
  ON CONFLICT (event_id) DO UPDATE SET processed_at = least(processed_webhook_events.processed_at, excluded.processed_at)`)

/** Written down, under this id, before the invoice is read: so one that is paid meanwhile, or days later, is given back too. */
const refundDueId = (invoiceId: string) => `plan-refund-due:${invoiceId}`

/**
 * Gives back what a plan checkout took, if it was completed after the deletion of the account was asked for. `completedAt` is in
 * whole seconds, as Stripe has it. One in the same second as the request can be from just before it, and is given back too.
 */
export async function refundIfLate(developerId: string, session: Stripe.Checkout.Session, completedAt: number): Promise<void> {
  const [{ askedAt }] = await db
    .select({ askedAt: sql<number | null>`extract(epoch FROM least(
      (SELECT min(c.created_at) FROM compliance_exports c WHERE c.entity_id = ${developerId} AND c.request_type = 'data-deletion'),
      (SELECT e.processed_at FROM processed_webhook_events e WHERE e.event_id = ${askedId + developerId})))::float8` })
    .from(developers)
    .where(isRow(developerId))
  if (askedAt === null || completedAt + 1 <= askedAt || session.amount_total === 0) return
  const invoiceId = typeof session.invoice === 'string' ? session.invoice : session.invoice?.id
  if (!invoiceId) return logger.error('billing.account_deletion.refund_by_hand', { sessionId: session.id })
  await db.insert(processedWebhookEvents).values({ eventId: refundDueId(invoiceId), source: 'settlegrid', eventType: 'plan.refund_due' }).onConflictDoNothing()
  await refundDue(invoiceId)
}

/** Whether the payment of this invoice is to be given back. */
async function isRefundDue(invoiceId: string): Promise<boolean> {
  const id = processedWebhookEvents.eventId
  return (await db.select({ id }).from(processedWebhookEvents).where(eq(id, refundDueId(invoiceId)))).length > 0
}

/**
 * Gives the payment of an invoice back, if that is due and it has been paid: a bank debit takes days, and Stripe sends `invoice.paid`
 * then. Safe to repeat: Stripe makes one refund for an invoice, and one that is refunded already counts as done.
 */
export async function refundDue(invoiceId: string): Promise<void> {
  if (!(await isRefundDue(invoiceId))) return
  const run = stripeCalls(CALL_MS)
  const invoice = await run((options) => getStripeClient().invoices.retrieve(invoiceId, {}, options))
  if (invoice && invoice.status !== 'paid') return logger.info('billing.account_deletion.refund_waits_for_payment', { invoiceId })
  if (invoice?.amount_paid === 0) return
  const payment = typeof invoice?.payment_intent === 'string' ? invoice.payment_intent : invoice?.payment_intent?.id
  if (!payment) return logger.error('billing.account_deletion.refund_by_hand', { invoiceId })
  try {
    const refund = await run((options) => getStripeClient().refunds.create({ payment_intent: payment, reason: 'requested_by_customer' }, { ...options, idempotencyKey: `late-plan-invoice:${invoiceId}` }))
    const [refundId, status] = [refund?.id, refund?.status]
    // Stripe has sent the money, or is about to: `pending`. If that fails later, it sends `refund.failed`.
    if (status === 'succeeded' || status === 'pending') return logger.warn('billing.account_deletion.late_checkout_refunded', { invoiceId, refundId, status })
    logger.error('billing.account_deletion.refund_by_hand', { invoiceId, refundId, status })
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code !== 'charge_already_refunded') throw err
  }
}
