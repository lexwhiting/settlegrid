import { and, desc, eq, sql } from 'drizzle-orm'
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
const PER_RUN = 500

interface Call {
  id: string
  consumerId: string
  toolId: string
  developerId: string
  costCents: number
}

/** Stores the result of a call's check, and warns the buyer if the score is above 80. */
export async function closeFraudCheck(call: Call, { flagged, riskScore, reasons }: FraudResult): Promise<void> {
  if (riskScore > 80) {
    logger.warn('fraud.flagged', { ...call, riskScore, reasons })
    finishAfterReply('sdk.fraud_warning', warnBuyer(call, riskScore, reasons))
  }
  await db
    .update(invocations)
    .set({ metadata: sql`${invocations.metadata} - 'settlegridFraudCheck'`, ...(flagged ? { isFlagged: true } : {}) })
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

/**
 * For the scheduled job: does the checks that are still open. Gives their number.
 * After two minutes, because the request that charged the call can't be at work any more by then.
 */
export async function doOpenFraudChecks(): Promise<number> {
  const calls = await db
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
    .where(and(isOpen, sql`${invocations.createdAt} BETWEEN now() - interval '7 days' AND now() - interval '2 minutes'`))
    .orderBy(desc(invocations.createdAt))
    .limit(PER_RUN)

  let done = 0
  for (const { createdAt, keyCreatedAt, keyLastUsedAt, ...call } of calls) {
    try {
      const past = { ...(await usageUpTo(call.id)), at: createdAt }
      await closeFraudCheck(call, await detectFraud({ ...call, keyCreatedAt, keyLastUsedAt: keyLastUsedAt ? new Date(keyLastUsedAt) : null, past }))
      done++
    } catch (err) {
      logger.error('fraud.open_check_failed', { invocationId: call.id }, err)
    }
  }
  return done
}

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
