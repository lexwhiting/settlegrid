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

// The account routes have 60 seconds for the whole deletion. A slow Stripe call
// has to fail in time for the deletion to be recorded as failed and retried.
const REQUEST_OPTIONS: Stripe.RequestOptions = { timeout: 8_000, maxNetworkRetries: 1 }

function hasEnded(subscription: Stripe.Subscription): boolean {
  return subscription.status === 'canceled' || subscription.status === 'incomplete_expired'
}

/** Runs a Stripe call; an object Stripe no longer has gives null, any other error is thrown. */
async function unlessMissing<T>(call: () => Promise<T>): Promise<T | null> {
  try {
    return await call()
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'resource_missing') return null
    throw err
  }
}

/**
 * Cancels, immediately and without a refund, every subscription of this Stripe
 * customer that has not ended, plus the stored subscription. Listing by customer
 * finds a subscription whose id never reached our database.
 *
 * Safe to repeat: an ended or missing subscription counts as done. Any other
 * Stripe error is thrown, so the caller can stop and retry later.
 *
 * Returns the ids it dealt with.
 */
export async function cancelSubscriptions(account: {
  customerId?: string | null
  subscriptionId?: string | null
}): Promise<string[]> {
  const { customerId, subscriptionId } = account
  if (!customerId && !subscriptionId) return []

  const stripe = getStripeClient()
  const running = new Set<string>()

  if (customerId) {
    await unlessMissing(async () => {
      for await (const subscription of stripe.subscriptions.list(
        { customer: customerId, limit: 100 },
        REQUEST_OPTIONS,
      )) {
        if (!hasEnded(subscription)) running.add(subscription.id)
      }
    })
  }

  if (subscriptionId && !running.has(subscriptionId)) {
    const stored = await unlessMissing(() =>
      stripe.subscriptions.retrieve(subscriptionId, {}, REQUEST_OPTIONS),
    )
    if (stored && !hasEnded(stored)) running.add(subscriptionId)
  }

  for (const id of running) {
    await unlessMissing(() => stripe.subscriptions.cancel(id, {}, REQUEST_OPTIONS))
    logger.info('billing.account_deletion.subscription_ended', { subscriptionId: id })
  }

  return subscriptionId ? [...new Set([...running, subscriptionId])] : [...running]
}
