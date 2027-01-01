/**
 * Plan subscriptions and account deletion: ends a developer's Stripe
 * subscriptions, and tells a deleted developer row from a live one.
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
export function deletedDeveloperEmail(developerId: string): string {
  return `deleted-${developerId}@deleted.settlegrid.ai`
}

/**
 * The account is deleted, or its deletion has started. From then on no billing event may change the row: the deletion
 * finds the subscriptions by the Stripe ids in it.
 */
function developerIsLeaving(developerId: string) {
  return sql`(${developers.email} = ${deletedDeveloperEmail(developerId)} OR EXISTS (SELECT 1 FROM compliance_exports c
    WHERE c.entity_id = ${developerId} AND c.request_type = 'data-deletion' AND c.status <> 'completed'))`
}
export const developerIsStaying = (developerId: string) => sql`NOT ${developerIsLeaving(developerId)}`
export const isLeaving = (developerId: string) => sql<boolean>`${developerIsLeaving(developerId)}`

/**
 * A subscription that an event reports for an account that is being deleted is
 * written down with the events, under this id, before it is cancelled. The
 * deletion looks at all of them, so it can't be completed while one still runs.
 */
const notedId = (developerId: string, subscriptionId = '') => `subscription-to-end:${developerId}:${subscriptionId}`
/** As a column of a select: those that are written down, with commas. */
export const notedSubscriptions = (developerId: string) => sql<string | null>`(SELECT string_agg(split_part(e.event_id, ':', 3), ',')
  FROM processed_webhook_events e WHERE starts_with(e.event_id, ${notedId(developerId)}))`

/** Writes the subscription down if the account is being deleted, or is deleted. Waits for a wipe that is running. */
export async function noteIfLeaving(developerId: string, subscriptionId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [developer] = await tx.select({ isLeaving: isLeaving(developerId) }).from(developers).where(eq(developers.id, developerId)).for('update')
    if (!developer?.isLeaving) return false
    const note = { eventId: notedId(developerId, subscriptionId), eventType: 'subscription.to_end' }
    await tx.insert(processedWebhookEvents).values(note).onConflictDoNothing()
    return true
  })
}

/**
 * The account routes have 60 seconds for the whole deletion. Ending the
 * subscriptions gets this much of it, and the last look before the wipe as much
 * as one call. The rest is for removing the login and wiping the data, or for
 * recording that the deletion failed.
 */
const BUDGET_MS = 25_000
const CALL_MS = 8_000

/** Every status of a subscription that has not ended. */
const RUNNING = ['active', 'trialing', 'past_due', 'unpaid', 'paused', 'incomplete'] as const

function hasEnded(subscription: Stripe.Subscription): boolean {
  return subscription.status === 'canceled' || subscription.status === 'incomplete_expired'
}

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

/** Every subscription with our developer id, page by page. Throws if Stripe doesn't give them all in time. */
async function findOurs(developerId: string, run: ReturnType<typeof stripeCalls>): Promise<Stripe.Subscription[]> {
  const found: Stripe.Subscription[] = []
  let page: string | null | undefined
  do {
    const answer = await run((options) => getStripeClient().subscriptions.search({ query: `metadata['developerId']:'${developerId}'`, limit: 100, page: page ?? undefined }, options))
    if (!answer || (answer.has_more && !answer.next_page)) throw new Error('Stripe did not give every subscription of this account')
    found.push(...answer.data)
    page = answer.has_more ? answer.next_page : null
  } while (page)
  return found
}

/** `noted`: what `notedSubscriptions` gives. */
type Account = { developerId: string; customerId?: string | null; subscriptionId?: string | null; noted?: string | null }

/**
 * Subscriptions that have not ended: those we know, which are the stored one and
 * the ones an event reported during the deletion, those with our developer id, and
 * up to 100 per status of each of their customers and the stored customer. So one
 * whose id never reached our database, or was overwritten there, is found as well.
 * The search by developer id can miss one of the last minutes, so it is not the
 * only way. Ended subscriptions don't take up room in the lists, which are asked
 * for at the same time.
 */
async function findRunning({ developerId, customerId, subscriptionId, noted }: Account, run: ReturnType<typeof stripeCalls>): Promise<string[]> {
  const stripe = getStripeClient()
  const known = [...new Set([subscriptionId, ...(noted?.split(',') ?? [])])].filter((id) => typeof id === 'string')
  const [ours, ...retrieved] = await Promise.all([
    findOurs(developerId, run),
    ...known.map((id) => run((options) => stripe.subscriptions.retrieve(id, {}, options))),
  ])
  const found = [...retrieved, ...ours].filter((s) => s !== null)
  const owners = found.map(({ customer }) => (typeof customer === 'string' ? customer : customer.id))
  const customers = [...new Set([customerId, ...owners])].filter((id) => typeof id === 'string')
  const pages = await Promise.all(
    customers.flatMap((customer) =>
      RUNNING.map((status) => run((options) => stripe.subscriptions.list({ customer, status, limit: 100 }, options))),
    ),
  )
  const ids = pages.flatMap((page) => page?.data.map(({ id }) => id) ?? [])
  return [...new Set([...retrieved.flatMap((s) => (s && !hasEnded(s) ? [s.id] : [])), ...ids])]
}

/**
 * Cancels, immediately and without a refund, every subscription of this account
 * that has not ended, until Stripe has none left.
 *
 * Safe to repeat: an ended or missing subscription counts as done. Any other
 * Stripe error, or running out of time, is thrown, so the caller can stop and
 * retry later. Those that were found are cancelled before more are looked for, so
 * the time can't run out on the search alone, and a retry finds only what is left.
 */
export async function cancelSubscriptions(account: Account, budgetMs = BUDGET_MS): Promise<void> {
  const run = stripeCalls(budgetMs)
  for (let ids = await findRunning(account, run); ids.length > 0; ids = await findRunning(account, run)) {
    for (const id of ids) {
      await run((options) => getStripeClient().subscriptions.cancel(id, {}, options))
      logger.info('billing.account_deletion.subscription_ended', { subscriptionId: id })
    }
  }
}

/** Throws if Stripe has a subscription of this account that has not ended, or can't tell in time. */
export async function assertNoSubscriptions(account: Account): Promise<void> {
  const ids = await findRunning(account, stripeCalls(CALL_MS))
  if (ids.length > 0) throw new Error(`Subscriptions were added during the deletion: ${ids.join(', ')}`)
}
