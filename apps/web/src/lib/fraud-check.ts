import { and, eq, notInArray, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { finishAfterReply } from './after-reply'
import { db } from './db'
import { apiKeys, consumers, developers, invocations, tools } from './db/schema'
import { suspiciousActivityEmail } from './email'
import { claimDailyWarning, detectFraud, planLimit, type FraudResult, type PastUsage, type Plan } from './fraud'
import { isOwn, notedRefusal, ownNotes, refusedUntil, storeRefusal } from './key-checks'
import { logger } from './logger'
import { sendNotificationEmail } from './notifications'

/** A call on the SDK path is checked for fraud after it is charged. The charge stores the note `fraudCheck` with the call, in the
 * same transaction, and storing the result removes it. So if the server stops in between, or the result can't be stored, the
 * call still says that its check is open, and the anomaly detection job does it. Nothing here moves money. */
export const openFraudCheck = (id: string, keyLastUsedAt: Date | null | undefined, notes = {}) => ownNotes(id, { ...notes, fraudCheck: { keyLastUsedAt: keyLastUsedAt ?? null } })
const isOpen = and(isOwn(invocations), sql`${invocations.metadata} #> '{settlegrid,fraudCheck}' IS NOT NULL`)
const [BATCH, WORK_MS, STEP_MS] = [100, 60_000, 2_000]

type Call = Record<'id' | 'consumerId' | 'toolId' | 'developerId', string> & { costCents: number }

/** Stores the result of a call's check, and warns the buyer if the score is above 80. With `until`, key checks are refused until then.
 * That is stored in the same transaction. If it can't be, the check stays open, and the refusal and a note of `until` are stored each
 * on its own, if they can be: a later check can score the call lower, since it doesn't know everything that this one does, and
 * charges are limited from now on by either of them (see admitCharge), not only when that check is done. */
export async function closeFraudCheck(call: Call, { flagged, riskScore, reasons }: FraudResult, until?: number, isLate = false): Promise<void> {
  if (riskScore > 80) {
    logger.warn('fraud.flagged', { ...call, riskScore, reasons })
    finishAfterReply('sdk.fraud_warning', warnBuyer(call, riskScore, reasons))
  }
  const change = (to: Pick<typeof db, 'update'>, metadata: SQL, isFlagged = false) =>
    to.update(invocations).set({ metadata, ...(isFlagged ? { isFlagged } : {}) }).where(and(eq(invocations.id, call.id), isOpen))
  const result = sql`jsonb_set(${invocations.metadata}, '{settlegrid}', (${invocations.metadata} -> 'settlegrid') - 'fraudCheck' || ${JSON.stringify({ refusedUntil: until })}::jsonb)`
  if (!until) return void (await change(db, result, flagged))
  try {
    await db.transaction(async (tx) => {
      await storeRefusal(tx, call.consumerId, until, isLate)
      await change(tx, result, true)
    })
  } catch (err) {
    await Promise.allSettled([
      db.transaction((tx) => storeRefusal(tx, call.consumerId, until, isLate)),
      db.transaction(async (tx) => change(tx, sql`jsonb_set(${invocations.metadata}, '{settlegrid,fraudCheck,until}', ${isLate ? sql`${String(until)}::jsonb` : await notedRefusal(tx, call.consumerId, until)})`)),
    ])
    throw err
  }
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

/** For the scheduled job: does the checks that are still open, for up to a minute, and gives their number. A check stays open
 * until its result is stored. They come in random order, so calls whose check keeps failing can't keep taking up the minute
 * before the others, and nothing has to be stored about a try for that. */
export async function doOpenFraudChecks(): Promise<number> {
  const stopAt = performance.now() + WORK_MS
  const failed: string[] = []
  let done = 0
  while (performance.now() < stopAt) {
    const calls = await inTime(openChecks(failed), stopAt - performance.now())
    for (const { createdAt, keyCreatedAt, keyLastUsedAt, until, tier, isFoundingMember, ...call } of calls) {
      if (performance.now() > stopAt) return done
      try {
        const plan = { tier, isFoundingMember }
        const past = { ...(await inTime(usageUpTo(call.id, plan))), at: createdAt }
        const check = detectFraud({ ...call, keyCreatedAt, keyLastUsedAt: keyLastUsedAt ? new Date(keyLastUsedAt) : null, plan, past })
        // A refusal that was decided then, or is now, as of the call. It is over, so it only counts for charges with a key that
        // has passed no check since.
        await inTime(check.then((result) => closeFraudCheck(call, result, until ?? refusedUntil(result.riskScore, createdAt.getTime()), true)))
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
      ...{ id: invocations.id, consumerId: invocations.consumerId, toolId: invocations.toolId, developerId: tools.developerId },
      ...{ costCents: invocations.costCents, createdAt: invocations.createdAt, keyCreatedAt: apiKeys.createdAt },
      ...{ tier: developers.tier, isFoundingMember: developers.isFoundingMember },
      keyLastUsedAt: sql<string | null>`${invocations.metadata} #>> '{settlegrid,fraudCheck,keyLastUsedAt}'`,
      until: sql<number | null>`(${invocations.metadata} #>> '{settlegrid,fraudCheck,until}')::float8`,
    })
    .from(invocations)
    .innerJoin(tools, eq(tools.id, invocations.toolId))
    .innerJoin(developers, eq(developers.id, tools.developerId))
    .innerJoin(apiKeys, eq(apiKeys.id, invocations.apiKeyId))
    .where(and(isOpen, sql`${invocations.createdAt} <= now() - interval '2 minutes'`, notInArray(invocations.id, failed)))
    .orderBy(sql`random()`)
    .limit(BATCH)

/** The buyer's paid SDK calls in the minute, the hour and the day up to this one. Calls through the proxy, which has its own
 * counters, don't have our notes, and neither do calls from before the notes existed. Like the counters, the numbers of calls
 * are of those to tools on plans with the same limit, by the plans as they are now. A window of the counters in Redis starts with its first call, so they can say less than this. */
async function usageUpTo(id: string, plan: Plan): Promise<Omit<PastUsage, 'at'>> {
  const prior = alias(invocations, 'prior')
  const within = (time: string) => sql`${prior.createdAt} > ${invocations.createdAt} - ${sql.raw(`interval '${time}'`)}`
  const isSameTool = eq(prior.toolId, invocations.toolId)
  const isCounted = and(eq(prior.consumerId, invocations.consumerId), sql`${prior.createdAt} <= ${invocations.createdAt}`, within('24 hours'),
    sql`${prior.costCents} > 0`, eq(prior.isTest, false), isOwn(prior))
  const counts = db
    .select({
      ...{ tier: developers.tier, isFoundingMember: developers.isFoundingMember, perHour: sql<number>`count(*)::int` },
      perMinute: sql<number>`(count(*) FILTER (WHERE ${within('1 minute')}))::int`,
    })
    .from(invocations)
    .innerJoin(prior, and(isCounted, within('1 hour')))
    .innerJoin(tools, eq(tools.id, prior.toolId))
    .innerJoin(developers, eq(developers.id, tools.developerId))
    .where(eq(invocations.id, id))
    .groupBy(developers.tier, developers.isFoundingMember)
  const others = db
    .select({
      centsPerHour: sql<number>`(sum(${prior.costCents}) FILTER (WHERE ${within('1 hour')}))::float8`,
      isDuplicate: sql<boolean>`bool_or(${prior.id} <> ${invocations.id} AND ${isSameTool} AND ${prior.costCents} = ${invocations.costCents} AND ${within('2 seconds')})`,
      // The call itself, then the ones before it
      amounts: sql<number[]>`to_json((array_agg(${prior.costCents} ORDER BY ${prior.id} = ${invocations.id} DESC, ${prior.createdAt} DESC) FILTER (WHERE ${isSameTool}))[1:20])`,
    })
    .from(invocations)
    .innerJoin(prior, isCounted)
    .where(eq(invocations.id, id))
  const [byPlan, [usage]] = await Promise.all([counts, others])
  const samePlan = byPlan.filter((one) => planLimit(one) === planLimit(plan))
  const total = (key: 'perMinute' | 'perHour') => samePlan.reduce((sum, one) => sum + one[key], 0)
  return { ...usage, callsPerMinute: total('perMinute'), callsPerHour: total('perHour') }
}
