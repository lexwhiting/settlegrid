/**
 * Plan subscriptions and account deletion: ends a developer's Stripe
 * subscriptions, and tells a deleted developer row from a live one.
 *
 * SERVER-ONLY: reaches Stripe through the shared client in lib/rails.ts.
 */
import { sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { developers } from '@/lib/db/schema'
import { logger } from '@/lib/logger'
import { getStripeClient } from '@/lib/rails'

/**
 * The email a deleted developer row carries. The row itself is kept, so this
 * value is what marks it as deleted.
 */
export function deletedDeveloperEmail(developerId: string): string {
  return `deleted-${developerId}@deleted.settlegrid.ai`
}

/** WHERE condition: the developer row has not been wiped by an account deletion. */
export function developerNotDeleted(developerId: string) {
  return sql`${developers.email} <> ${deletedDeveloperEmail(developerId)}`
}

/**
 * The account routes have 60 seconds for the whole deletion. All Stripe calls
 * together get this much of it. The rest is for removing the login and wiping
 * the data, or for recording that the deletion failed.
 */
const BUDGET_MS = 25_000
const CALL_MS = 8_000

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

/**
 * Cancels, immediately and without a refund, every subscription of this Stripe
 * customer that has not ended, plus the stored subscription. Listing by customer
 * finds a subscription whose id never reached our database.
 *
 * Safe to repeat: an ended or missing subscription counts as done. Any other
 * Stripe error, or running out of time, is thrown, so the caller can stop and
 * retry later. The retry goes on with the subscriptions that are left.
 *
 * Returns the ids it dealt with.
 */
export async function cancelSubscriptions(
  account: { customerId?: string | null; subscriptionId?: string | null },
  budgetMs = BUDGET_MS,
): Promise<string[]> {
  const { customerId, subscriptionId } = account
  if (!customerId && !subscriptionId) return []

  const stripe = getStripeClient()
  const run = stripeCalls(budgetMs)
  const running = new Set<string>()

  if (customerId) {
    let after: string | undefined
    do {
      const page = await run((options) =>
        stripe.subscriptions.list({ customer: customerId, limit: 100, starting_after: after }, options),
      )
      for (const subscription of page?.data ?? []) {
        if (!hasEnded(subscription)) running.add(subscription.id)
      }
      after = page?.has_more ? page.data.at(-1)?.id : undefined
    } while (after)
  }

  if (subscriptionId && !running.has(subscriptionId)) {
    const stored = await run((options) => stripe.subscriptions.retrieve(subscriptionId, {}, options))
    if (stored && !hasEnded(stored)) running.add(subscriptionId)
  }

  for (const id of running) {
    await run((options) => stripe.subscriptions.cancel(id, {}, options))
    logger.info('billing.account_deletion.subscription_ended', { subscriptionId: id })
  }

  return subscriptionId ? [...new Set([...running, subscriptionId])] : [...running]
}
