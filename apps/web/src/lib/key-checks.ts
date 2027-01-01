import { and, eq, sql, type SQLWrapper } from 'drizzle-orm'
import { errorResponse } from './api'
import { db } from './db'
import { apiKeys, consumers, invocations } from './db/schema'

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
const CHARGES_AFTER_REFUSAL = 50

/** The platform's own notes about a paid SDK call, in its metadata. They count only with the id of that call: a caller can
 * send any metadata, also before these notes existed, but not that id, since the server makes it when it stores the call. */
export const ownNotes = (id: string, notes: object = {}) => ({ settlegrid: { id, ...notes } })
export const isOwn = ({ id, metadata }: Record<'id' | 'metadata', SQLWrapper>) => sql`${metadata} #>> '{settlegrid,id}' = ${id}::text`

/** The buyer's calls stored after `since` whose note `name` has a time of `from` or later. */
const noted = (consumerId: string, since: SQLWrapper, name: 'refusedUntil' | 'afterRefusal', from: number) =>
  and(eq(invocations.consumerId, consumerId), sql`${invocations.createdAt} > ${since}`, isOwn(invocations), sql`${invocations.metadata} #> ${`{settlegrid,${name}}`}::text[] >= to_jsonb(${from}::bigint)`)

type Tx = Pick<typeof db, 'select'>
export type NotAdmitted = 'KEY_CHECK_REQUIRED' | 'FRAUD_DETECTED'

/** Whether a new paid charge is taken. If so, `notes` are stored with it, and with `checkAgain` the caller is told to check the key
 * before its next call. Runs in the transaction of the charge, after the buyer's balance for the tool is locked. */
export async function admitCharge(tx: Tx, consumerId: string, lastCheck?: Date | null): Promise<{ refused?: NotAdmitted; notes?: object; checkAgain?: boolean }> {
  const now = Date.now()
  const checkedAt = lastCheck?.getTime() ?? 0
  if (now - checkedAt > HOUR) return { refused: 'KEY_CHECK_REQUIRED' }
  // The call that led to a refusal was stored at most a minute before it, since a request can't run longer.
  const sinceCheck = sql`${new Date(checkedAt - 2 * MINUTE).toISOString()}::timestamptz`
  const [refusal] = await tx.select({ id: invocations.id }).from(invocations).where(noted(consumerId, sinceCheck, 'refusedUntil', checkedAt + REFUSED_MS)).limit(1)
  if (!refusal) return { checkAgain: now - checkedAt > HOUR / 2 }
  // Locked until the charge is stored, so that charges at several tools are counted one after another.
  await tx.select({ id: consumers.id }).from(consumers).where(eq(consumers.id, consumerId)).for('no key update')
  const [{ taken }] = await tx.select({ taken: sql<number>`count(*)::int` }).from(invocations).where(noted(consumerId, sql`now() - interval '62 minutes'`, 'afterRefusal', now - HOUR))
  if (taken >= CHARGES_AFTER_REFUSAL) return { refused: 'FRAUD_DETECTED' }
  return { notes: { afterRefusal: now }, checkAgain: true }
}

/** What the caller is told if a charge is not taken. The SDK doesn't send the charge again for either. */
export const notAdmitted = (code: NotAdmitted) =>
  code === 'FRAUD_DETECTED'
    ? errorResponse('Request blocked due to suspicious activity.', 429, code)
    : errorResponse('Check the API key before the call: it has not passed a check in the last hour.', 403, code)

/** Stores that the key passed a check, as of when it began: a refusal since then comes after it. */
export const storeKeyCheck = (keyId: string, began: Date) =>
  db.update(apiKeys).set({ lastUsedAt: sql`greatest(${apiKeys.lastUsedAt}, ${began.toISOString()}::timestamptz)` }).where(eq(apiKeys.id, keyId))

/** Stores, after the reply, that the key was used in another way. Not while the buyer's key checks are refused, since that would count as a check. */
export function storeKeyUse(keyId: string, consumerId: string): void {
  const now = new Date()
  const refusal = sql`SELECT 1 FROM ${invocations} WHERE ${noted(consumerId, sql`now() - interval '2 minutes'`, 'refusedUntil', now.getTime())}`
  db.update(apiKeys)
    .set({ lastUsedAt: now })
    .where(and(eq(apiKeys.id, keyId), sql`NOT EXISTS (${refusal})`))
    .then(() => {})
    .catch(() => {})
}
