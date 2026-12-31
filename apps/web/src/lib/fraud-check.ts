import { and, asc, eq, notInArray, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { finishAfterReply } from './after-reply'
import { db } from './db'
import { apiKeys, consumers, invocations, tools } from './db/schema'
import { suspiciousActivityEmail } from './email'
import { claimDailyWarning, detectFraud, type FraudResult, type PastUsage } from './fraud'
import { logger } from './logger'
import { sendNotificationEmail } from './notifications'

/**
 * A call on the SDK path is checked for fraud after it is charged. The charge stores `settlegridFraudCheck` with the
 * call, in the same transaction, and storing the result removes it. So if the server stops in between, or the result can't be
 * stored, the call still says that its check is open, and the anomaly detection job does it. Nothing here moves money.
 */
export const openFraudCheck = (keyLastUsedAt: Date | null | undefined) => ({ settlegridFraudCheck: { keyLastUsedAt: keyLastUsedAt ?? null } })
const isOpen = sql`${invocations.metadata} -> 'settlegridFraudCheck' IS NOT NULL`
const BATCH = 100
const WORK_MS = 60_000
const STEP_MS = 2_000

interface Call {
  id: string
  consumerId: string
  toolId: string
  developerId: string
  costCents: number
}

/** Stores the result of a call's check, and warns the buyer if the score is above 80. Above 95 it refuses key checks for a minute after the call. */
export async function closeFraudCheck(call: Call, { flagged, riskScore, reasons }: FraudResult): Promise<void> {
  if (riskScore > 80) {
    logger.warn('fraud.flagged', { ...call, riskScore, reasons })
    finishAfterReply('sdk.fraud_warning', warnBuyer(call, riskScore, reasons))
  }
  await db
    .update(invocations)
    .set({ metadata: sql`${invocations.metadata} - 'settlegridFraudCheck' || ${JSON.stringify(riskScore > 95 ? { settlegridRefusesKeyChecks: true } : {})}::jsonb`, ...(flagged ? { isFlagged: true } : {}) })
    .where(and(eq(invocations.id, call.id), isOpen))
}

/** Once a day per buyer. Critical, so it doesn't depend on the buyer's email preferences. */
async function warnBuyer({ consumerId, developerId }: Call, riskScore: number, reasons: string[]): Promise<void> {
  if (!(await claimDailyWarning(consumerId))) return
  const [consumer] = await db.select({ email: consumers.email }).from(consumers).where(eq(consumers.id, consumerId)).limit(1)
  if (!consumer?.email) return
  const { subject, html } = suspiciousActivityEmail(consumer.email, reasons, riskScore)
  await sendNotificationEmail({ developerId, eventKey: 'suspicious_activity', email: consumer.email, subject, html, critical: true })
}

/** Fails if `work` has no answer in time, so that it can't hold up the rest. An answer that comes later still counts. */
const inTime = <T>(work: PromiseLike<T>, ms = STEP_MS) =>
  Promise.race([work, new Promise<never>((_done, fail) => setTimeout(fail, ms, new Error('no answer in time')))])

/**
 * For the scheduled job: does the checks that are still open, the oldest first, for up to a minute. Gives their number.
 * A check stays open until its result is stored. One that fails or gets no answer is left for the next run.
 */
export async function doOpenFraudChecks(): Promise<number> {
  const stopAt = performance.now() + WORK_MS
  const failed: string[] = []
  let done = 0
  while (performance.now() < stopAt) {
    const calls = await inTime(openChecks(failed), stopAt - performance.now())
    for (const { createdAt, keyCreatedAt, keyLastUsedAt, ...call } of calls) {
      if (performance.now() > stopAt) return done
      try {
        const past = { ...(await inTime(usageUpTo(call.id))), at: createdAt }
        const check = detectFraud({ ...call, keyCreatedAt, keyLastUsedAt: keyLastUsedAt ? new Date(keyLastUsedAt) : null, past })
        await inTime(check.then((result) => closeFraudCheck(call, result)))
        done++
      } catch (err) {
        failed.push(call.id)
        logger.error('fraud.open_check_failed', { callId: call.id }, err)
      }
    }
    if (calls.length < BATCH) return done
  }
  return done
}

/** Only calls that are two minutes old: the request that charged a newer one may still be at work on its check. */
const openChecks = (failed: string[]) =>
  db
    .select({
      id: invocations.id,
      consumerId: invocations.consumerId,
      toolId: invocations.toolId,
      developerId: tools.developerId,
      costCents: invocations.costCents,
      createdAt: invocations.createdAt,
      keyCreatedAt: apiKeys.createdAt,
      keyLastUsedAt: sql<string | null>`${invocations.metadata} -> 'settlegridFraudCheck' ->> 'keyLastUsedAt'`,
    })
    .from(invocations)
    .innerJoin(tools, eq(tools.id, invocations.toolId))
    .innerJoin(apiKeys, eq(apiKeys.id, invocations.apiKeyId))
    .where(and(isOpen, sql`${invocations.createdAt} <= now() - interval '2 minutes'`, notInArray(invocations.id, failed)))
    .orderBy(asc(invocations.createdAt))
    .limit(BATCH)

/**
 * The buyer's paid calls in the minute, the hour and the day up to this one, without those through the proxy, which has
 * its own counters. A window of the counters in Redis starts with its first call, so they can say less than this.
 */
async function usageUpTo(id: string): Promise<Omit<PastUsage, 'at'>> {
  const prior = alias(invocations, 'prior')
  const within = (time: string) => sql`${prior.createdAt} > ${invocations.createdAt} - ${sql.raw(`interval '${time}'`)}`
  const isSameTool = eq(prior.toolId, invocations.toolId)
  const [usage] = await db
    .select({
      callsPerMinute: sql<number>`(count(*) FILTER (WHERE ${within('1 minute')}))::int`,
      callsPerHour: sql<number>`(count(*) FILTER (WHERE ${within('1 hour')}))::int`,
      centsPerHour: sql<number>`(sum(${prior.costCents}) FILTER (WHERE ${within('1 hour')}))::int`,
      isDuplicate: sql<boolean>`bool_or(${prior.id} <> ${invocations.id} AND ${isSameTool} AND ${prior.costCents} = ${invocations.costCents} AND ${within('2 seconds')})`,
      // The call itself, then the ones before it
      amounts: sql<number[]>`to_json((array_agg(${prior.costCents} ORDER BY ${prior.id} = ${invocations.id} DESC, ${prior.createdAt} DESC) FILTER (WHERE ${isSameTool}))[1:20])`,
    })
    .from(invocations)
    .innerJoin(prior, and(
      eq(prior.consumerId, invocations.consumerId),
      sql`${prior.createdAt} <= ${invocations.createdAt}`,
      within('24 hours'),
      sql`${prior.costCents} > 0`,
      eq(prior.isTest, false),
      sql`${prior.metadata} ->> 'proxy' IS DISTINCT FROM 'true'`,
    ))
    .where(eq(invocations.id, id))
  return usage
}
