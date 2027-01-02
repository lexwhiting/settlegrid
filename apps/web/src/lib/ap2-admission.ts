/**
 * SERVER-ONLY: an AP2 credential lets one call run. Nothing collects money for AP2, so a call that runs uses it up, also if the tool
 * fails. For the same reason these are records of use, kept apart from the money ledger: no balance, payout or reconciliation reads them.
 */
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

/** A call to settle. `key` is the random value that its tool's server sends for it, if it does. */
type SettledCall = { operationId: string; toolId: string; method: string; key?: string }
const settledId = ({ operationId }: SettledCall) => `ap2-settled:${operationId}`

/** What this same call was settled at, if it was: same credential, tool, method and key. The price can have changed since. */
export async function findSettled(call: SettledCall): Promise<number | null> {
  if (!call.key) return null
  const [row] = await db.select({ what: processedWebhookEvents.eventType }).from(processedWebhookEvents).where(eq(processedWebhookEvents.eventId, settledId(call))).limit(1)
  const kept = row && JSON.parse(row.what)
  return kept && kept.toolId === call.toolId && kept.method === call.method && kept.key === call.key ? kept.costCents : null
}

/** Records that the call is settled, and gives what it was settled at. Null if the credential has settled another call, also one at the same time. */
export async function settleOnce(call: SettledCall, costCents: number): Promise<number | null> {
  const { toolId, method, key } = call
  const added = await db.insert(processedWebhookEvents).values({ eventId: settledId(call), source: 'ap2', eventType: JSON.stringify({ toolId, method, key, costCents }) })
    .onConflictDoNothing().returning({ id: processedWebhookEvents.eventId })
  return added.length > 0 ? costCents : findSettled(call)
}
