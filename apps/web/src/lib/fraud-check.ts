import { and, asc, eq, notInArray, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { finishAfterReply } from './after-reply'
import { db } from './db'
import { apiKeys, consumers, invocations, tools } from './db/schema'
import { suspiciousActivityEmail } from './email'
import { claimDailyWarning, detectFraud, REFUSED_SECONDS, type FraudResult, type PastUsage } from './fraud'
import { logger } from './logger'
import { sendNotificationEmail } from './notifications'

/**
 * A call on the SDK path is checked for fraud after it is charged. The charge stores `settlegridFraudCheck` with the
 * call, in the same transaction, and storing the result removes it. So if the server stops in between, or the result can't be
 * stored, the call still says that its check is open, and the anomaly detection job does it. Nothing here moves money.
 */
export const openFraudCheck = (keyLastUsedAt: Date | null | undefined) => ({ settlegridFraudCheck: { keyLastUsedAt: keyLastUsedAt ?? null } })
const isOpen = sql`${invocations.metadata} -> 'settlegridFraudCheck' IS NOT NULL`
const [BATCH, WORK_MS, STEP_MS] = [100, 60_000, 2_000]

type Call = Record<'id' | 'consumerId' | 'toolId' | 'developerId', string> & { costCents: number }

/**
 * Stores the result of a call's check, and warns the buyer if the score is above 80. If `isLive`, a score above 95 also refuses
 * key checks for a minute from now. A check that the scheduled job does comes too late for that.
 */
export async function closeFraudCheck(call: Call, { flagged, riskScore, reasons }: FraudResult, isLive = false): Promise<void> {
  const refusal = isLive && riskScore > 95 ? { settlegridRefusedUntil: Date.now() + REFUSED_SECONDS * 1000 } : {}
  if (riskScore > 80) {
    logger.warn('fraud.flagged', { ...call, riskScore, reasons })
    finishAfterReply('sdk.fraud_warning', warnBuyer(call, riskScore, reasons))
  }
  await db
    .update(invocations)
    .set({ metadata: sql`${invocations.metadata} - 'settlegridFraudCheck' || ${JSON.stringify(refusal)}::jsonb`, ...(flagged ? { isFlagged: true } : {}) })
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
 * For the scheduled job: does the checks that are still open, for up to a minute, and gives their number. A check stays open
 * until its result is stored. The call that has waited longest since it was made, or last tried, comes first. So one that
 * fails or gets no answer is tried again, but after those that were waiting, in the next run too.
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
        await inTime(noteTry(call.id))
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

const noteTry = (id: string) =>
  db.update(invocations).set({ metadata: sql`jsonb_set(${invocations.metadata}, '{settlegridFraudCheck,triedAt}', to_jsonb(${Date.now()}::bigint))` }).where(and(eq(invocations.id, id), isOpen))
const waitingSince = sql`coalesce(${invocations.metadata} -> 'settlegridFraudCheck' -> 'triedAt', to_jsonb(extract(epoch FROM ${invocations.createdAt}) * 1000))`

/** Only calls that are two minutes old: the request that charged a newer one may still be at work on its check. */
const openChecks = (failed: string[]) =>
  db
    .select({
      ...{ id: invocations.id, consumerId: invocations.consumerId, toolId: invocations.toolId, developerId: tools.developerId },
      ...{ costCents: invocations.costCents, createdAt: invocations.createdAt, keyCreatedAt: apiKeys.createdAt },
      keyLastUsedAt: sql<string | null>`${invocations.metadata} -> 'settlegridFraudCheck' ->> 'keyLastUsedAt'`,
    })
    .from(invocations)
    .innerJoin(tools, eq(tools.id, invocations.toolId))
    .innerJoin(apiKeys, eq(apiKeys.id, invocations.apiKeyId))
    .where(and(isOpen, sql`${invocations.createdAt} <= now() - interval '2 minutes'`, notInArray(invocations.id, failed)))
    .orderBy(asc(waitingSince))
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
    .innerJoin(prior, and(eq(prior.consumerId, invocations.consumerId), sql`${prior.createdAt} <= ${invocations.createdAt}`, within('24 hours'),
      sql`${prior.costCents} > 0`, eq(prior.isTest, false), sql`${prior.metadata} ->> 'proxy' IS DISTINCT FROM 'true'`))
    .where(eq(invocations.id, id))
  return usage
}
