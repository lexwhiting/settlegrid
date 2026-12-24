import type Stripe from 'stripe'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { developers, processedWebhookEvents } from '@/lib/db/schema'
import { logger } from '@/lib/logger'
import { canConnectAccountBePaid } from '@/lib/stripe-connect-account'

/** Connected-account events that can change whether a developer can be paid. */
const ACCOUNT_EVENTS = new Set<string>(['account.updated', 'account.application.deauthorized'])

export function isConnectAccountEvent(event: Stripe.Event): boolean {
  return ACCOUNT_EVENTS.has(event.type)
}

/** True when the event itself records Stripe turning charges or payouts back on. */
function wasReenabled(event: Stripe.Event): boolean {
  const before = event.data.previous_attributes as Partial<Stripe.Account> | undefined
  return before?.charges_enabled === false || before?.payouts_enabled === false
}

/**
 * Bring a developer's stored payout status in line with their Stripe account.
 *
 * Events can arrive late or out of order, so the event only says that something
 * changed, and Stripe is asked for the account as it is now. Claiming the event
 * and changing the status commit together: if either fails, Stripe's retry starts
 * over.
 *
 *  - Can't be paid any more: 'active' becomes 'needs_reconnect', which stops payouts.
 *  - Can be paid: an unfinished onboarding becomes 'active'. 'needs_reconnect' does
 *    so only if this event turned the account back on, because that status can also
 *    mean that the developer's bank refused a payout, which Stripe's flags don't show.
 */
export async function syncConnectStatus(
  stripe: Pick<Stripe, 'accounts'>,
  event: Stripe.Event,
  accountId: string,
): Promise<'duplicate' | 'unchanged' | 'stopped' | 'enabled'> {
  const { outcome, developerId } = await db.transaction(async (tx) => {
    // One event per account at a time, so the latest answer from Stripe is stored
    // last. Not a lock on the developer row: every paid call updates that row.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`stripe-connect:${accountId}`}))`)

    const claimed = await tx
      .insert(processedWebhookEvents)
      .values({ eventId: event.id, source: 'stripe-connect', eventType: event.type })
      .onConflictDoNothing({ target: processedWebhookEvents.eventId })
      .returning({ eventId: processedWebhookEvents.eventId })
    if (claimed.length === 0) return { outcome: 'duplicate' as const, developerId: null }

    const [linked] = await tx
      .select({ id: developers.id })
      .from(developers)
      .where(eq(developers.stripeConnectId, accountId))
      .limit(1)
    // An account that was replaced, or not stored yet. Nothing is paid to it.
    if (!linked) return { outcome: 'unchanged' as const, developerId: null }

    const payable = await canConnectAccountBePaid(stripe, accountId)
    const from = !payable
      ? ['active']
      : ['pending', 'incomplete', ...(wasReenabled(event) ? ['needs_reconnect'] : [])]
    const changed = await tx
      .update(developers)
      .set({ stripeConnectStatus: payable ? 'active' : 'needs_reconnect', updatedAt: new Date() })
      .where(
        and(
          eq(developers.id, linked.id),
          eq(developers.stripeConnectId, accountId),
          inArray(developers.stripeConnectStatus, from),
        ),
      )
      .returning({ id: developers.id })
    if (changed.length === 0) return { outcome: 'unchanged' as const, developerId: linked.id }
    return { outcome: payable ? ('enabled' as const) : ('stopped' as const), developerId: linked.id }
  })

  const details = { eventId: event.id, eventType: event.type, accountId, developerId }
  if (outcome === 'stopped') logger.error('stripe.connect_webhook.payouts_stopped', details)
  else logger.info(`stripe.connect_webhook.account_${outcome}`, details)
  return outcome
}
