/** SERVER-ONLY: the pause between an earlier version's last bought credit and this version's first. */
import { and, eq, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { processedWebhookEvents } from '@/lib/db/schema'

const HANDOVER = eq(processedWebhookEvents.eventId, 'checkout-credit:handover')
/** Whether an earlier version has handled an event since the pause began: it was still at work, or it came back. Only its events have this source. */
const isEarlierBack = sql<boolean>`EXISTS (SELECT 1 FROM processed_webhook_events e WHERE e.source = 'stripe' AND e.processed_at > ${processedWebhookEvents}.processed_at)`

/**
 * Earlier versions add bought credit too, and don't look at the checkout's record. Right after a release, one of their requests
 * can still be at work, for up to a minute (`maxDuration` of the billing webhook). So the webhook notes its first event here, of
 * any kind, and adds no bought credit in the 5 minutes after it: Stripe sends those events again. Then no earlier request is
 * left, and what they recorded is final. If an earlier version has handled any event since, the 5 minutes begin again, so a
 * release after a rollback waits too. That is looked up for bought credit only.
 */
export async function isHandoverDone(isForCredit: boolean): Promise<boolean> {
  const isDone = sql<boolean>`${processedWebhookEvents.processedAt} < now() - interval '5 minutes'`
  const [noted] = await db.select({ isDone, ...(isForCredit ? { isEarlierBack } : {}) }).from(processedWebhookEvents).where(HANDOVER).limit(1)
  if (!noted) await db.insert(processedWebhookEvents).values({ eventId: 'checkout-credit:handover', source: 'settlegrid', eventType: 'release' }).onConflictDoNothing()
  else if (noted.isEarlierBack) await db.update(processedWebhookEvents).set({ processedAt: sql`now()` }).where(and(HANDOVER, isEarlierBack))
  return noted?.isDone === true && !noted.isEarlierBack
}
