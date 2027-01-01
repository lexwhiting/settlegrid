/** SERVER-ONLY: an AP2 credential lets one call run. Nothing collects money for AP2, so a call that runs uses it up, also if the tool fails. */
import { and, eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { processedWebhookEvents } from '@/lib/db/schema'

const record = (operationId: string, toolId: string, method: string) => ({ eventId: `ap2:${operationId}`, source: 'ap2', eventType: `${toolId}:${method}` })

/** Verify asks this last, before the tool runs. Only the first request with the credential gets true, also if several ask at the same time. */
export async function admitOnce(...call: Parameters<typeof record>): Promise<boolean> {
  const added = await db.insert(processedWebhookEvents).values(record(...call)).onConflictDoNothing().returning({ id: processedWebhookEvents.eventId })
  return added.length > 0
}

/** Settle asks this: whether the credential was admitted for this tool and method. */
export async function isAdmitted(...call: Parameters<typeof record>): Promise<boolean> {
  const { eventId, eventType } = record(...call)
  const found = await db.select({ id: processedWebhookEvents.eventId }).from(processedWebhookEvents)
    .where(and(eq(processedWebhookEvents.eventId, eventId), eq(processedWebhookEvents.eventType, eventType))).limit(1)
  return found.length > 0
}
