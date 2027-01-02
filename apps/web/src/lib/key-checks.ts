import { and, eq, exists, gt, lte, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { errorResponse } from './api'
import { db } from './db'
import { consumers, invocations, processedWebhookEvents } from './db/schema'

/**
 * A paid call on the SDK path is charged after the tool has run, and the key is checked before it. So a charge is taken only
 * from a key that passed a check in the last hour. After a check the SDK runs tools for a few minutes without another one, and
 * a tool can take a while. So a buyer whose checks are refused (see fraud.ts) can still have calls under way. Nothing says
 * which charges are for those, so a number of them is taken, and no more until the key passes a check again.
 */
const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** A refusal lasts this long from when it was decided. */
export const REFUSED_MS = MINUTE
/** Until when the buyer's key checks are refused for a call with this score, if they are. */
export const refusedUntil = (riskScore: number, decidedAt: number) => (riskScore > 95 ? decidedAt + REFUSED_MS : undefined)
const CHARGES_AFTER_REFUSAL = 50
/** A fraud check has its result well before this. If it has none by then, the server stopped or the result can't be stored. */
const RESULT_MS = 5_000

/** The platform's own notes about a paid SDK call, in its metadata. They count only with the id of that call: a caller can
 * send any metadata, also before these notes existed, but not that id, since the server makes it when it stores the call. */
export const ownNotes = (id: string, notes: object = {}) => ({ settlegrid: { id, ...notes } })
export const isOwn = ({ id, metadata }: Record<'id' | 'metadata', SQLWrapper>) => sql`${metadata} #>> '{settlegrid,id}' = ${id}::text`

/** Times about keys and buyers that no other table has a place for, each with an id of its own in the table of handled events. */
const passedId = (keyId: string) => `key-check:${keyId}`
const refusedId = (consumerId: string) => `key-checks-refused:${consumerId}`
const SOURCE = { source: 'settlegrid', eventType: 'sdk.key_check' }

type Tx = Pick<typeof db, 'select'>
export type NotAdmitted = 'KEY_CHECK_REQUIRED' | 'FRAUD_DETECTED'

/** Whether a new paid charge is taken. If so, `notes` are stored with it, and with `checkAgain` the caller is told to check the key
 * before its next call. Runs in the transaction of the charge, after the buyer's balance for the tool is locked. */
export async function admitCharge(tx: Tx, consumerId: string, keyId: string, lastUsedAt?: Date | null): Promise<{ refused?: NotAdmitted; notes?: object; checkAgain?: boolean }> {
  const now = Date.now()
  const { checkedAt, isRefused } = await keyState(tx, consumerId, keyId, lastUsedAt, now)
  if (now - checkedAt > HOUR) return { refused: 'KEY_CHECK_REQUIRED' }
  if (!isRefused) return { checkAgain: now - checkedAt > HOUR / 2 }
  // Locked until the charge is stored, so that charges at several tools are counted one after another.
  await tx.select({ id: consumers.id }).from(consumers).where(eq(consumers.id, consumerId)).for('no key update')
  const isCounted = and(eq(invocations.consumerId, consumerId), sql`${invocations.createdAt} > now() - interval '62 minutes'`, isOwn(invocations),
    sql`${invocations.metadata} #> '{settlegrid,afterRefusal}' >= to_jsonb(${now - HOUR}::bigint)`)
  const [{ taken }] = await tx.select({ taken: sql<number>`count(*)::int` }).from(invocations).where(isCounted)
  if (taken >= CHARGES_AFTER_REFUSAL) return { refused: 'FRAUD_DETECTED' }
  return { notes: { afterRefusal: now }, checkAgain: true }
}

/** When the key last passed a check, and whether the buyer may have been refused since. That is so if the refusal is stored, or may be
 * missing: a call of the buyer has a note that it was refused, which closeFraudCheck leaves if it can't store the refusal, or its fraud
 * check should have had a result by now. Nobody knows that one, so it counts as a refusal. Closing a fraud check moves the evidence from
 * the call to the refusal. So this is one statement, which sees both as of one moment: two could miss it in both places. */
async function keyState(tx: Tx, consumerId: string, keyId: string, lastUsedAt: Date | null | undefined, now: number) {
  const { metadata, createdAt } = invocations
  const at = (id: string) => sql`(SELECT processed_at FROM processed_webhook_events WHERE event_id = ${id})`
  // Without a time of its own, the key has not been used since the release that stores it: then its last use was before that.
  const key = sql`(SELECT coalesce(${at(passedId(keyId))}, ${lastUsedAt?.toISOString() ?? null}::timestamptz, 'epoch') AS checked_at) AS key`
  const minutesBefore = (minutes: number) => sql`${createdAt} >= key.checked_at - ${sql.raw(`interval '${minutes} minutes'`)}`
  const checkedMs = sql<number>`round(extract(epoch FROM key.checked_at) * 1000)::float8`
  const isNoted = sql`(${metadata} #>> '{settlegrid,fraudCheck,until}')::float8 >= ${checkedMs} + ${REFUSED_MS}::float8`
  // The check of a call from up to a minute before can still have been at work when the key passed: a request runs for a minute at most.
  const isOverdue = and(minutesBefore(1), lte(createdAt, new Date(now - RESULT_MS)))
  const isUnsettled = exists(tx.select({ id: invocations.id }).from(invocations)
    .where(and(eq(invocations.consumerId, consumerId), minutesBefore(2), isOwn(invocations), sql`${metadata} #> '{settlegrid,fraudCheck}' IS NOT NULL`, or(isNoted, isOverdue))))
  const isStored = sql`coalesce(${at(refusedId(consumerId))} >= key.checked_at + ${sql.raw(`interval '${REFUSED_MS} milliseconds'`)}, false)`
  const [state] = await tx.select({ checkedAt: checkedMs, isRefused: sql<boolean>`${isStored} OR ${isUnsettled}` }).from(key).limit(1)
  return state
}

/** What the caller is told if a charge is not taken. The SDK doesn't send the charge again for either. */
export const notAdmitted = (code: NotAdmitted) =>
  code === 'FRAUD_DETECTED'
    ? errorResponse('Request blocked due to suspicious activity.', 429, code)
    : errorResponse('Check the API key before the call: it has not passed a check in the last hour.', 403, code)

const LATER_STAYS = sql`(event_id) DO UPDATE SET processed_at = greatest(processed_webhook_events.processed_at, excluded.processed_at)`
const time = (at: Date) => sql`${at.toISOString()}::timestamptz`

/** Whether the stored refusal of the buyer's key checks lasts until later than now. */
export const isRefusalStored = async (consumerId: string) => (await db.select({ id: processedWebhookEvents.eventId }).from(processedWebhookEvents)
  .where(and(eq(processedWebhookEvents.eventId, refusedId(consumerId)), gt(processedWebhookEvents.processedAt, new Date()))).limit(1)).length > 0

/** Stores until when the buyer's key checks are refused: in the transaction that stores the result of the fraud check, or on its own if that fails. */
export const storeRefusal = (to: Pick<typeof db, 'execute'>, consumerId: string, until: number) =>
  to.execute(sql`INSERT INTO processed_webhook_events (event_id, source, event_type, processed_at)
    VALUES (${refusedId(consumerId)}, ${SOURCE.source}, ${SOURCE.eventType}, ${time(new Date(until))}) ON CONFLICT ${LATER_STAYS}`)

/** Stores when the key was used, and the time of its last check. It is one statement: if one of them can't be stored, neither is.
 * So a new time of use, which counts for a key without a time of its last check, never stands alone. */
const storeUse = (keyId: string, usedAt: Date, checkedAt: SQL, ifStored: SQL) =>
  db.execute(sql`
    WITH checked AS (
      INSERT INTO processed_webhook_events (event_id, source, event_type, processed_at)
      SELECT ${passedId(keyId)}, ${SOURCE.source}, ${SOURCE.eventType}, ${checkedAt} FROM api_keys WHERE id = ${keyId} ON CONFLICT ${ifStored})
    UPDATE api_keys SET last_used_at = ${time(usedAt)} WHERE id = ${keyId}`)

/** Stores that the key passed a check, as of when it began: a refusal since then comes after it. */
export async function storeKeyCheck(keyId: string, began: Date): Promise<void> {
  await storeUse(keyId, began, time(began), LATER_STAYS)
}

/** Stores, after the reply, that the key was used in another way. That is not a check: a key without a time of its last check
 * first gets one, of its last use until now, or of long ago. */
export async function storeKeyUse(keyId: string): Promise<void> {
  try {
    await storeUse(keyId, new Date(), sql`coalesce(last_used_at, 'epoch')`, sql`DO NOTHING`)
  } catch {
    // As before: it is only shown, and the next use stores it.
  }
}
