/** SERVER-ONLY: the pause between an earlier version's last bought credit and this version's first. */
import { eq, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { processedWebhookEvents } from '@/lib/db/schema'

const HANDOVER = eq(processedWebhookEvents.eventId, 'checkout-credit:handover')

/**
 * Earlier versions add bought credit too, and don't look at the checkout's record. Right after a release, one of their requests
 * can still be at work, for up to a minute (`maxDuration` of the billing webhook). So the webhook notes its first event here, of
 * any kind, and adds no bought credit in the 5 minutes after it: Stripe sends those events again. Then no earlier request is
 * left, and what they recorded is final.
 */
export async function isHandoverDone(): Promise<boolean> {
  const isDone = sql<boolean>`${processedWebhookEvents.processedAt} < now() - interval '5 minutes'`
  const [noted] = await db.select({ isDone }).from(processedWebhookEvents).where(HANDOVER).limit(1)
  if (!noted) await db.insert(processedWebhookEvents).values({ eventId: 'checkout-credit:handover', eventType: 'release' }).onConflictDoNothing()
  return noted?.isDone === true
}
