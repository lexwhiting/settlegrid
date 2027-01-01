/**
 * Plan subscriptions and account deletion: ends a developer's Stripe subscriptions, and tells a deleted row from a live one.
 *
 * SERVER-ONLY: reaches Stripe through the shared client in lib/rails.ts.
 */
import { eq, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { db } from '@/lib/db'
import { developers, processedWebhookEvents } from '@/lib/db/schema'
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
export const developerIsStaying = (developerId: string) => sql`NOT ${isLeaving(developerId)}`

/**
 * Each subscription of a completed checkout is written down with the events, under this id. The deletion looks at all of
 * them, so it can't be completed while one still runs, also if a later event has replaced it in the row.
 */
const notedId = (developerId: string, subscriptionId = '') => `plan-subscription:${developerId}:${subscriptionId}`
/** As a column of a select: those that are written down, with commas. */
export const notedSubscriptions = (developerId: string) => sql<string | null>`(SELECT string_agg(split_part(e.event_id, ':', 3), ',')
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
    .select({ isLeaving: isLeaving(developerId), customerId: developers.stripeCustomerId, subscriptionId: developers.stripeSubscriptionId, noted: notedSubscriptions(developerId) })
    .from(developers)
    .where(isRow(developerId))
  return account
}

/**
 * Writes the subscription down, and changes the row unless the account is being deleted, or is deleted. Both with the row
 * locked, so it waits for a wipe that is running, and a deletion that was asked for while it waited counts.
 */
export async function addSubscription(developerId: string, subscriptionId: string, change: (tx: Transaction) => Promise<unknown>): Promise<'active' | 'leaving' | 'unknown'> {
  return db.transaction(async (tx) => {
    const account = await lockAccount(tx, developerId)
    if (!account) return 'unknown'
    const note = { eventId: notedId(developerId, subscriptionId), eventType: 'plan.subscription' }
    await tx.insert(processedWebhookEvents).values(note).onConflictDoNothing()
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

/** Runs one Stripe call for a new plan in the same way. A deletion waits for it, so it gets one attempt of at most 8 seconds. */
export async function callIfStaying<T>(developerId: string, call: (options: Stripe.RequestOptions) => Promise<T>): Promise<T> {
  const answers: T[] = []
  const isCalled = await changePlanIfStaying(developerId, async () => answers.push(await call({ timeout: CALL_MS, maxNetworkRetries: 0 })))
  if (!isCalled) throw new AccountClosing()
  return answers[0]
}

/**
 * Whether the event is a completed plan checkout of an account that is deleted, or being deleted. Then it is handled again
 * each time it comes: the server can stop after it noted the event and before it cancelled the subscription, and Stripe
 * sends an event again that got no answer.
 */
export async function isCheckoutOfLeaving(event: Stripe.Event): Promise<boolean> {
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

/** Every status of a subscription that has not ended. */
const RUNNING = ['active', 'trialing', 'past_due', 'unpaid', 'paused', 'incomplete'] as const
const runningIn = (found: Found) => found.flatMap((s) => (s && s.status !== 'canceled' && s.status !== 'incomplete_expired' ? [s.id] : []))

/**
 * Gives a function that runs Stripe calls until the time is up, and then throws.
 * An object Stripe no longer has gives null, any other error is thrown.
 */
function stripeCalls(budgetMs: number) {
  const deadline = Date.now() + budgetMs
  return async <T>(call: (options: Stripe.RequestOptions) => Promise<T>): Promise<T | null> => {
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
}

type Run = ReturnType<typeof stripeCalls>
type Found = (Stripe.Subscription | null)[]
/** `noted`: what `notedSubscriptions` gives. */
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

/** Those we know: the stored one, and the ones of completed checkouts. */
function retrieveKnown({ subscriptionId, noted }: Account, run: Run): Promise<Found> {
  const ids = [...new Set([subscriptionId, ...(noted?.split(',') ?? [])])].filter((id) => typeof id === 'string')
  return Promise.all(ids.map((id) => run((options) => getStripeClient().subscriptions.retrieve(id, {}, options))))
}

/** The customers of these subscriptions, ended or not, and the stored customer. */
function customersOf(found: Found, customerId?: string | null): string[] {
  const owners = found.map((s) => (typeof s?.customer === 'string' ? s.customer : s?.customer.id))
  return [...new Set([customerId, ...owners])].filter((id) => typeof id === 'string')
}

/** Up to 100 per status of each customer, asked for at the same time. Ended ones don't take up room. */
async function listRunning(customers: string[], run: Run): Promise<string[]> {
  const calls = customers.flatMap((customer) => RUNNING.map((status) => ({ customer, status, limit: 100 })))
  const pages = await Promise.all(calls.map((params) => run((options) => getStripeClient().subscriptions.list(params, options))))
  return pages.flatMap((page) => page?.data.map(({ id }) => id) ?? [])
}

/**
 * Cancels, immediately and without a refund, every subscription of this account that has not ended, until Stripe has none left.
 *
 * Each step cancels what it finds before the next one looks for more: first those we know and all others of their customers
 * and of the stored customer, then those that a search shows as running, then the customers of the ended ones, page by
 * page. So a slow or failed search holds up nothing that was found without it, and a retry finds only what is left.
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
  const cancelWithCustomers = async (found: Found, customerId?: string | null) => {
    await cancel(runningIn(found).filter((id) => !cancelled.has(id))) // a search can be behind
    const customers = customersOf(found, customerId).filter((id) => !emptied.has(id))
    for (let ids = await listRunning(customers, run); ids.length > 0; ids = await listRunning(customers, run)) await cancel(ids)
    customers.forEach((id) => emptied.add(id))
  }

  const search = Promise.all(RUNNING.map(async (status) => (await searchOurs(account.developerId, run, status).next()).value ?? []))
  search.catch(() => {}) // thrown below, after those we know are cancelled
  await cancelWithCustomers(await retrieveKnown(account, run), account.customerId)
  await cancelWithCustomers((await search).flat())
  for await (const page of searchOurs(account.developerId, run)) await cancelWithCustomers(page)
}

/** Throws if Stripe has a subscription of this account that has not ended, or can't tell in time. */
export async function assertNoSubscriptions(account: Account): Promise<void> {
  const run = stripeCalls(CALL_MS)
  const searchAll = async () => {
    const all: Found = []
    for await (const page of searchOurs(account.developerId, run)) all.push(...page)
    return all
  }
  const [known, ours] = await Promise.all([retrieveKnown(account, run), searchAll()])
  const ids = [...new Set([...runningIn(known), ...(await listRunning(customersOf([...known, ...ours], account.customerId), run))])]
  if (ids.length > 0) throw new Error(`Subscriptions were added during the deletion: ${ids.join(', ')}`)
}
