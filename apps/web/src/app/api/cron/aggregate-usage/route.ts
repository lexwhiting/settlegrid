import { NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { invocations, developers, tools } from '@/lib/db/schema'
import { sql, eq, and, gte, lt, inArray } from 'drizzle-orm'
import { successResponse, errorResponse, internalErrorResponse } from '@/lib/api'
import { verifyCronAuth } from '@/lib/cron-auth'
import { logger } from '@/lib/logger'
import { apiLimiter, checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { getRedis } from '@/lib/redis'
import { usageWarning80Email, usageWarning90Email, usageExceededEmail } from '@/lib/email'
import { sendNotificationEmailResult } from '@/lib/notifications'
import { deliverOnce } from '@/lib/notification-delivery'
import { utcMonthStart, utcNextMonthStart, utcMonthKey } from '@/lib/utc-periods'
import { getEffectiveTier, getTierConfig, TIER_LIMITS } from '@/lib/tier-config'

export const maxDuration = 60

/**
 * After a UTC month ends, its warnings are still checked for this long, under that
 * month's keys: a level crossed after the month's last hourly run is sent (naming the
 * month), and a send Resend refused just before midnight is considered again. Two days,
 * so later runs in the window can still consider them if a run or two is missed.
 */
const CATCH_UP_MS = 48 * 60 * 60 * 1000

/**
 * Delivery records outlive the longest month plus its catch-up. With the cutoff passed to
 * deliverOnce (the end of the month's catch-up), nothing can be sent twice even if a run
 * stalls: no send starts after the cutoff, and every record lives until at least then.
 */
const RECORD_TTL_SECS = 40 * 24 * 60 * 60

/**
 * The plan each developer with usage was on, per UTC month, as of the latest read of it
 * inside the month: one Redis hash per month, field = developer id, value =
 * `<readAt>|{tier, limit}`, where readAt is the database's start time of the statement
 * that read the plan (microseconds since the epoch).
 * The month-end catch-up judges a month against the plan the developer had in it,
 * never the plan they have now (an upgrade or downgrade after the month ended would
 * otherwise invent or suppress a warning). There is no plan-history table, so this
 * snapshot is the record; a developer without one gets no catch-up email.
 */
const planKey = (monthKey: string) => `usage-plan:${monthKey}`

/**
 * Writes each field ARGV[3], ARGV[5], ... of hash KEYS[1] to the value after it, only if
 * the field holds no reading or an older one (its `<readAt>|` prefix below ARGV[1]), then
 * sets the TTL ARGV[2]; atomically. Overlapping runs therefore keep the newest reading,
 * whichever of them writes last. Returns the number of fields written.
 */
const RECORD_IF_NEWER =
  "local at = tonumber(ARGV[1]) local n = 0 " +
  "for i = 3, #ARGV, 2 do " +
  "local prev = redis.call('hget', KEYS[1], ARGV[i]) " +
  "local p = prev and tonumber(string.match(prev, '^(%d+)|')) " +
  "if not p or p < at then redis.call('hset', KEYS[1], ARGV[i], ARGV[i + 1]) n = n + 1 end " +
  "end " +
  "redis.call('expire', KEYS[1], ARGV[2]) return n"
/** Fields per HSET call, to keep each request small. */
const PLAN_CHUNK = 500

type MonthPlan = { tier: string; limit: number | null }

/** Parses a record value `<readAt>|{tier, limit}`; anything else is no record. */
function parsePlan(v: unknown): MonthPlan | null {
  if (typeof v !== 'string') return null
  const m = /^\d+\|(.*)$/s.exec(v)
  if (!m) return null
  let o: unknown
  try { o = JSON.parse(m[1]) } catch { return null }
  if (!o || typeof o !== 'object') return null
  const { tier, limit } = o as { tier?: unknown; limit?: unknown }
  if (typeof tier !== 'string') return null
  if (limit !== null && !(typeof limit === 'number' && Number.isFinite(limit) && limit > 0)) return null
  return { tier, limit: limit as number | null }
}

/**
 * Vercel Cron handler: checks each developer's ops in a UTC month against their tier
 * limit and sends at most one warning email per level and month at 80%, 90% and 100%: the
 * current month, and for the first CATCH_UP_MS of a month the month before too.
 * Org cost allocations are paused (see below).
 * Schedule: hourly at :50 (vercel.json). A level crossed since the last run, and a
 * send Resend refused, are considered again on the next scheduled run.
 */
export async function GET(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)
    const rl = await checkRateLimit(apiLimiter, `cron-aggregate-usage:${ip}`)
    if (!rl.success) return errorResponse('Too many requests.', 429, 'RATE_LIMIT_EXCEEDED')

    // Verify CRON_SECRET header (fail-closed: reject if secret is not configured)
    const auth = verifyCronAuth(request.headers)
    if (auth === 'no-secret') {
      logger.error('cron.aggregate_usage.no_secret', { msg: 'CRON_SECRET not configured' })
      return errorResponse('CRON_SECRET not configured', 500, 'CONFIG_ERROR')
    }
    if (auth === 'unauthorized') {
      return errorResponse('Unauthorized', 401, 'UNAUTHORIZED')
    }

    // The UTC calendar month, whatever the server's time zone; and the month before
    // while it is still being caught up on
    const now = new Date()
    const periodStart = utcMonthStart(now)
    const periodEnd = utcNextMonthStart(now)
    const monthKey = utcMonthKey(now)
    const months = [periodStart]
    if (now.getTime() - periodStart.getTime() < CATCH_UP_MS) {
      months.unshift(utcMonthStart(new Date(periodStart.getTime() - 1)))
    }

    // Org cost allocations are paused (founder decision 2026-11-22). The earlier phase
    // matched organization members (developer ids) against invocation consumer ids,
    // added a duplicate row per member on every run and had no reader in the
    // dashboard. Existing cost_allocations rows are left as they are.

    const totals = { developersWithUsage: 0, alertsSent: 0, failed: 0, skipped: 0 }
    const redis = getRedis()
    for (const monthStart of months) {
      await warnForMonth(monthStart, monthStart.getTime() !== periodStart.getTime(), redis, totals)
    }

    logger.info('cron.aggregate_usage.completed', {
      period: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      month: monthKey,
      ...(months.length > 1 ? { caughtUp: months[0].toISOString() } : {}),
      ...totals,
    })

    return successResponse({
      period: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      month: monthKey,
      ...(months.length > 1 ? { caughtUp: months[0].toISOString() } : {}),
      ...totals,
    })
  } catch (error) {
    logger.error('cron.aggregate_usage.failed', {}, error)
    return internalErrorResponse(error)
  }
}

/**
 * Warns each developer at the highest level they reached in the UTC month starting at
 * `monthStart`, once per level and month. `pastMonth` names the month in the email:
 * it is sent after the month ended (the catch-up).
 */
async function warnForMonth(
  monthStart: Date,
  pastMonth: boolean,
  redis: ReturnType<typeof getRedis>,
  totals: { developersWithUsage: number; alertsSent: number; failed: number; skipped: number },
) {
  const monthEnd = utcNextMonthStart(monthStart)
  const monthKey = utcMonthKey(monthStart)
  const monthName = pastMonth
    ? monthStart.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    : undefined

  // Ops this month per developer, counted as the usage page counts them (every
  // invocation of the developer's tools). Timestamps go to SQL as ISO strings: the
  // postgres-js driver cannot serialize a JS Date inside a sql template.
  const usage = await db
    .select({ developerId: tools.developerId, opCount: sql<number>`count(*)::int` })
    .from(invocations)
    .innerJoin(tools, eq(invocations.toolId, tools.id))
    .where(and(
      gte(invocations.createdAt, sql`${monthStart.toISOString()}::timestamptz`),
      lt(invocations.createdAt, sql`${monthEnd.toISOString()}::timestamptz`),
    ))
    .groupBy(tools.developerId)
  if (!pastMonth) totals.developersWithUsage = usage.length

  // No tier warns below 80% of the smallest limit.
  const minLimit = Math.min(...Object.values(TIER_LIMITS).map((t) => t.opsPerMonth))
  const opsByDev = new Map(
    usage.filter((u) => u.opCount >= minLimit * 0.8).map((u) => [u.developerId, u.opCount])
  )
  const devCols = {
    id: developers.id,
    email: developers.email,
    name: developers.name,
    tier: developers.tier,
    isFoundingMember: developers.isFoundingMember,
  }
  // The current month reads every developer with usage, to record their plan for the
  // month's catch-up (any of them may cross a level after the month's last run); the
  // catch-up reads only the developers near a level.
  const ids = pastMonth ? [...opsByDev.keys()] : usage.map((u) => u.developerId)
  // readAt: when the database started the statement that read these plans (its snapshot),
  // in microseconds since the epoch; it orders readings from overlapping runs.
  const devRows = ids.length === 0 ? [] : await db
    .select({ ...devCols, readAt: sql<string>`(extract(epoch from statement_timestamp()) * 1000000)::bigint::text` })
    .from(developers)
    .where(inArray(developers.id, ids))

  // The plan the usage page shows (founding members get Scale); the monthly ops limit is
  // soft (tools keep working), legacy and academic tiers included; Enterprise has none.
  const currentPlan = (d: (typeof devRows)[number]): MonthPlan => {
    const tier = getEffectiveTier(d.tier, d.isFoundingMember)
    const limit = getTierConfig(tier).opsPerMonth
    return { tier, limit: Number.isFinite(limit) ? limit : null }
  }

  let monthPlans: Record<string, unknown> | null = null
  if (!pastMonth && Date.now() >= monthEnd.getTime()) {
    // The plans above were read live. If the month ended before they came back (a run
    // that stalled across midnight), they may already be next month's plans: keep the
    // month's last record, written by a run that read them inside the month.
    logger.warn('cron.aggregate_usage.plan_record_skipped', { month: monthKey, reason: 'month_ended' })
  } else if (!pastMonth) {
    // Record this month's plans, read inside the month; the newest reading wins, even
    // when runs overlap. Best effort: the current month's warnings don't depend on it.
    try {
      const readAt = devRows[0]?.readAt
      if (readAt && /^\d+$/.test(readAt)) {
        const args = devRows.flatMap((d) => [d.id, `${readAt}|${JSON.stringify(currentPlan(d))}`])
        for (let i = 0; i < args.length; i += 2 * PLAN_CHUNK) {
          await redis.eval(RECORD_IF_NEWER, [planKey(monthKey)], [readAt, String(RECORD_TTL_SECS), ...args.slice(i, i + 2 * PLAN_CHUNK)])
        }
      }
    } catch (err) {
      logger.warn('cron.aggregate_usage.plan_record_failed', { month: monthKey, error: err instanceof Error ? err.message : String(err) })
    }
  } else if (devRows.length > 0) {
    try {
      monthPlans = await redis.hgetall(planKey(monthKey))
    } catch (err) {
      logger.warn('cron.aggregate_usage.plan_read_failed', { month: monthKey, error: err instanceof Error ? err.message : String(err) })
    }
  }

  const candidates = devRows.filter((d) => opsByDev.has(d.id))
  for (const dev of candidates) {
    try {
      // The catch-up uses the plan recorded for that month, never today's plan
      const plan = pastMonth ? parsePlan(monthPlans?.[dev.id]) : currentPlan(dev)
      if (!plan) {
        totals.skipped++
        logger.warn('cron.aggregate_usage.no_month_plan', { developerId: dev.id, month: monthKey })
        continue
      }
      const { tier } = plan
      if (plan.limit === null) continue // Enterprise has no cap
      const limit = plan.limit

      const currentOps = opsByDev.get(dev.id) ?? 0
      const usagePct = (currentOps / limit) * 100
      const devName = dev.name ?? 'Developer'

      // Determine which threshold level to alert at
      let level: '80' | '90' | '100' | null = null
      if (usagePct >= 100) {
        level = '100'
      } else if (usagePct >= 90) {
        level = '90'
      } else if (usagePct >= 80) {
        level = '80'
      }

      if (!level) continue

      // Build and send the appropriate email
      let email: { subject: string; html: string }
      if (level === '100') {
        email = usageExceededEmail(devName, currentOps, limit, tier, monthName)
      } else if (level === '90') {
        email = usageWarning90Email(devName, currentOps, limit, tier, monthName)
      } else {
        email = usageWarning80Email(devName, currentOps, limit, tier, monthName)
      }

      // At most once per level and month (lib/notification-delivery): a send Resend
      // refused is considered again on the next scheduled run; an uncertain one is never
      // resent (logged).
      const result = await deliverOnce(redis, {
        key: `usage-alert:${dev.id}:${monthKey}:${level}`,
        recordTtlSecs: RECORD_TTL_SECS,
        // The email's wording ("this month" or the month's name) is fixed when it is built,
        // so the cutoff matches it: a current-month email is never sent after the month ends
        // (a run that crosses midnight sends nothing; the catch-up then sends it naming the
        // month), and a catch-up email is never sent after the catch-up ends.
        notAfterMs: pastMonth ? monthEnd.getTime() + CATCH_UP_MS : monthEnd.getTime(),
        render: () => ({ to: dev.email, ...email }),
        send: (payload, idempotencyKey) => sendNotificationEmailResult({
          developerId: dev.id,
          eventKey: 'usage_alert',
          email: payload.to,
          subject: payload.subject,
          html: payload.html,
          idempotencyKey,
        }),
      })

      if (result === 'delivered' || result === 'busy') continue
      if (result === 'expired') {
        // Past the month's catch-up (a run that stalled into the cutoff): never sent late
        totals.skipped++
        logger.warn('cron.aggregate_usage.past_cutoff', { developerId: dev.id, month: monthKey, level })
        continue
      }
      if (result === 'ambiguous') {
        // It may or may not have gone out: recorded, never resent; reconcile by hand
        totals.failed++
        logger.error('cron.aggregate_usage.delivery_ambiguous', { developerId: dev.id, month: monthKey, level })
        continue
      }
      if (result === 'failed') {
        totals.failed++
        logger.warn('cron.aggregate_usage.send_failed', { developerId: dev.id, month: monthKey, level })
        continue
      }
      if (result === 'opted_out') {
        totals.skipped++ // the developer turned these off: recorded, not counted as sent
        continue
      }
      totals.alertsSent++

      logger.info('cron.aggregate_usage.alert_sent', {
        developerId: dev.id,
        month: monthKey,
        level,
        currentOps,
        limit,
        usagePct: Math.round(usagePct),
      })
    } catch (devErr) {
      // Don't let one developer failure stop the batch; the next run retries it
      totals.failed++
      logger.error('cron.aggregate_usage.dev_alert_failed', { developerId: dev.id, month: monthKey }, devErr)
    }
  }
}
