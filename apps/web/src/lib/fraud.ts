import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { db } from './db'
import { invocations } from './db/schema'
import { getRedis, tryRedis as tryRedisForLong } from './redis'
import { isRefusalStored, REFUSED_MS } from './key-checks'
import { logger } from './logger'
import { getTierLimits } from './rate-limit'
import { accountLockedEmail, sendEmail } from './email'

export enum FraudSignal {
  RATE_SPIKE = 'rate_spike',
  NEW_KEY_HIGH_VALUE = 'new_key_high_value',
  RAPID_DUPLICATE = 'rapid_duplicate',
  HOURLY_VELOCITY = 'hourly_velocity',
  IP_VELOCITY = 'ip_velocity',
  SPENDING_VELOCITY = 'spending_velocity',
  MULTI_IP_KEY = 'multi_ip_key',
  DORMANT_KEY = 'dormant_key',
  UNUSUAL_AMOUNT = 'unusual_amount',
  CHARGEBACK_HISTORY = 'chargeback_history',
  SESSION_NESTING = 'session_nesting',
}

export interface FraudResult {
  flagged: boolean
  reasons: string[]
  signals: FraudSignal[]
  riskScore: number // 0-100
}

/** A buyer's use up to a call that is checked later. The amounts are those of the last 20 calls to the tool in 24 hours, the latest first. */
export type PastUsage = { at: Date; isDuplicate: boolean; amounts: number[] } & Record<'callsPerMinute' | 'callsPerHour' | 'centsPerHour', number>

/** Runs Redis commands. Together they get half a second: one that fails or is late gives null, and the counters in memory are used. */
function redisForHalfASecond() {
  const timeIsUp = new Promise<null>((done) => setTimeout(done, 500, null))
  return <T>(run: () => Promise<T>) => Promise.race([tryRedisForLong(run), timeIsUp])
}
const tryRedis = <T>(run: () => Promise<T>) => redisForHalfASecond()(run)
// In-memory fallback counters (used when Redis is unavailable)
const memoryCounters = new Map<string, { count: number; resetAt: number }>()
const memoryDuplicates = new Map<string, number>()
const memoryChargebacks = new Set<string>()
const memorySessionDepths = new Map<string, number>()


function incrMemoryCount(key: string, windowMs: number): number {
  const now = Date.now()
  const entry = memoryCounters.get(key)
  if (!entry || entry.resetAt <= now) {
    memoryCounters.set(key, { count: 1, resetAt: now + windowMs })
    return 1
  }
  entry.count += 1
  return entry.count
}

function checkMemoryDuplicate(key: string, windowMs: number): boolean {
  const now = Date.now()
  const lastSeen = memoryDuplicates.get(key)
  memoryDuplicates.set(key, now)
  if (lastSeen && now - lastSeen < windowMs) {
    return true
  }
  return false
}

/** The plan of the tool's developer. */
export interface Plan {
  tier: string | null
  isFoundingMember?: boolean | null
}

/** How many of a buyer's calls are suspicious. Without a plan (the proxy), the same for everyone. */
function callThresholds(plan?: Plan) {
  if (!plan) return { perMinute: 50, elevated: 30, perHour: 500, countedFor: '' }
  const limit = planLimit(plan)
  // Above what a buyer can reach within the plan. Its limit is a sliding window, which lets up to twice the limit through
  // in 60 seconds. An hour can touch 61 minutes, and with twice the limit in each, a buyer slightly over the plan meets
  // the plan limit and not this check.
  const perMinute = 2 * limit
  // Counted per limit: many calls to a tool on a large plan are not suspicious at one on a small plan.
  return { perMinute, elevated: 0.6 * perMinute, perHour: 61 * perMinute, countedFor: `:${limit}` }
}

/** The calls a minute that the plan allows a buyer. */
export const planLimit = ({ tier, isFoundingMember }: Plan) => getTierLimits(tier ?? 'free', isFoundingMember ?? undefined).sdk

/**
 * Detect potential fraud in metering requests.
 *
 * 12 signals are evaluated in parallel where possible:
 *   1. Rate spike — too many invocations in 60s from same consumer (see callThresholds)
 *   2. New key high value — key <24h old + single invocation >$10
 *   3. Rapid duplicate — same consumer+tool+cost within 2s
 *   4. Hourly velocity — too many invocations per hour (see callThresholds)
 *   5. IP velocity — >100/min from single IP, proxy only
 *   6. Spending velocity — >$50/hour accumulated spend
 *   7. Multi-IP key — key used from >5 unique IPs in 5 min
 *   8. Dormant key reactivation — key idle >30 days with high-value call
 *   9. Unusual amount — cost >5x median of recent amounts
 *  10. Chargeback history — consumer has prior chargebacks
 *  11. Session nesting depth — depth >3 levels
 *
 * Returns risk score 0-100, list of reasons, and typed signal identifiers.
 */
export async function detectFraud(params: {
  consumerId: string
  toolId: string
  costCents: number
  ip?: string
  keyId?: string
  keyCreatedAt?: Date
  keyLastUsedAt?: Date | null
  method?: string
  isProxy?: boolean // The proxy keeps its own counters: its unpaid calls must not refuse the buyer's SDK calls.
  plan?: Plan // Its limit decides how many calls are suspicious.
  past?: PastUsage // Checks a call as of then, and counts nothing. Its address isn't known any more.
}): Promise<FraudResult> {
  const { consumerId, toolId, costCents, ip, keyId, keyCreatedAt, keyLastUsedAt, past } = params
  const now = past?.at.getTime() ?? Date.now()
  const tryRedis = redisForHalfASecond()
  const counters = params.isProxy ? 'fraud:proxy' : 'fraud'
  const reasons: string[] = []
  const signals: FraudSignal[] = []
  let riskScore = 0

  try {
    const redis = getRedis()
    const { perMinute, elevated, perHour, countedFor } = callThresholds(params.plan)

    // ── Signal 1: Rate spike (>50 invocations in 60s) ─────────────────────────
    // 'NX' in the counters below: the window ends a fixed time after its first call. Without
    // it, each call would extend the window, and steady use would add up without end.
    const rateKey = `${counters}:rate:${consumerId}${countedFor}`
    const rateCount = past ? past.callsPerMinute : await tryRedis(async () => {
      const pipeline = redis.pipeline()
      pipeline.incr(rateKey)
      pipeline.expire(rateKey, 60, 'NX')
      const results = await pipeline.exec()
      return (results?.[0] as number) ?? null
    })

    const effectiveRate = rateCount ?? incrMemoryCount(rateKey, 60_000)

    if (effectiveRate > perMinute) {
      reasons.push(`Rate spike: ${effectiveRate} invocations in 60s (threshold: ${perMinute})`)
      signals.push(FraudSignal.RATE_SPIKE)
      riskScore += 50
    } else if (effectiveRate > elevated) {
      riskScore += 15 // Elevated but not flagged
    }

    // ── Signal 2: New key high value ──────────────────────────────────────────
    if (keyCreatedAt) {
      const keyAgeMs = now - keyCreatedAt.getTime()
      const isNewKey = keyAgeMs < 24 * 60 * 60 * 1000 // <24h
      if (isNewKey && costCents > 1000) {
        reasons.push(`New key high value: key age ${Math.floor(keyAgeMs / 3600000)}h, cost ${costCents} cents (threshold: 1000)`)
        signals.push(FraudSignal.NEW_KEY_HIGH_VALUE)
        riskScore += 40
      }
    }

    // ── Signal 3: Rapid duplicate (same consumer+tool+cost in 2s) ─────────────
    const dupeKey = `${counters}:dupe:${consumerId}:${toolId}:${costCents}`
    const dupeResult = past ? past.isDuplicate : await tryRedis(async () => {
      const existing = await redis.get<string>(dupeKey)
      await redis.set(dupeKey, '1', { ex: 2 })
      return existing !== null
    })

    const isDuplicate = dupeResult ?? checkMemoryDuplicate(dupeKey, 2000)

    if (isDuplicate) {
      reasons.push(`Rapid duplicate: same consumer+tool+cost within 2 seconds`)
      signals.push(FraudSignal.RAPID_DUPLICATE)
      riskScore += 30
    }

    // ── Signal 4: Multi-Window Velocity (Hourly) ──────────────────────────────
    const hourlyKey = `${counters}:rate:1h:${consumerId}${countedFor}`
    const hourlyCount = past ? past.callsPerHour : await tryRedis(async () => {
      const pipeline = redis.pipeline()
      pipeline.incr(hourlyKey)
      pipeline.expire(hourlyKey, 3600, 'NX')
      const results = await pipeline.exec()
      return (results?.[0] as number) ?? null
    })

    const effectiveHourly = hourlyCount ?? incrMemoryCount(hourlyKey, 3_600_000)

    if (effectiveHourly > perHour) {
      reasons.push(`Hourly velocity: ${effectiveHourly} invocations in 1h (threshold: ${perHour})`)
      signals.push(FraudSignal.HOURLY_VELOCITY)
      riskScore += 35
    }

    // ── Signal 5: Per-IP Velocity ─────────────────────────────────────────────
    const ipRateKey = `${counters}:ip-rate:${ip}`
    // Only for the proxy, where it is the caller's address. On the SDK path it is the tool's server, with all its buyers behind it.
    const ipRateCount = past || params.plan ? 0 : await tryRedis(async () => {
      const pipeline = redis.pipeline()
      pipeline.incr(ipRateKey)
      pipeline.expire(ipRateKey, 60, 'NX')
      const results = await pipeline.exec()
      return (results?.[0] as number) ?? null
    })

    const effectiveIpRate = ipRateCount ?? incrMemoryCount(ipRateKey, 60_000)

    if (effectiveIpRate > 100) {
      reasons.push(`IP velocity: ${effectiveIpRate} requests/min from ${ip} (threshold: 100)`)
      signals.push(FraudSignal.IP_VELOCITY)
      riskScore += 40
    }

    // ── Signal 6: Spending Velocity ($/hour) ──────────────────────────────────
    const spendKey = `${counters}:spend:1h:${consumerId}`
    const hourlySpend = past ? past.centsPerHour : await tryRedis(async () => {
      const pipeline = redis.pipeline()
      pipeline.incrbyfloat(spendKey, costCents)
      pipeline.expire(spendKey, 3600, 'NX')
      const results = await pipeline.exec()
      return (results?.[0] as number) ?? null
    })

    if (hourlySpend !== null && hourlySpend > 5000) {
      reasons.push(`Spending velocity: ${hourlySpend} cents in 1h (threshold: 5000)`)
      signals.push(FraudSignal.SPENDING_VELOCITY)
      riskScore += 35
    }

    // ── Signal 7: Key Used from Multiple IPs ──────────────────────────────────
    if (keyId && ip) {
      const fiveMinBucket = Math.floor(Date.now() / (5 * 60 * 1000))
      const keyIpKey = `${counters}:key-ips:${keyId}:${fiveMinBucket}`
      const uniqueIps = await tryRedis(async () => {
        const pipeline = redis.pipeline()
        pipeline.sadd(keyIpKey, ip)
        pipeline.scard(keyIpKey)
        pipeline.expire(keyIpKey, 300)
        const results = await pipeline.exec()
        return (results?.[1] as number) ?? null
      })

      if (uniqueIps !== null) {
        if (uniqueIps > 10) {
          reasons.push(`Multi-IP key: ${uniqueIps} unique IPs in 5min (threshold: 10)`)
          signals.push(FraudSignal.MULTI_IP_KEY)
          riskScore += 40
        } else if (uniqueIps > 5) {
          reasons.push(`Multi-IP key: ${uniqueIps} unique IPs in 5min (threshold: 5)`)
          signals.push(FraudSignal.MULTI_IP_KEY)
          riskScore += 25
        }
      }
    }

    // ── Signal 8: Dormant Key Reactivation ────────────────────────────────────
    if (keyLastUsedAt) {
      const dormantMs = now - keyLastUsedAt.getTime()
      const dormantDays = dormantMs / (24 * 60 * 60 * 1000)

      if (dormantDays > 90) {
        reasons.push(`Dormant key reactivation: ${Math.floor(dormantDays)} days inactive (threshold: 90)`)
        signals.push(FraudSignal.DORMANT_KEY)
        riskScore += 30
      } else if (dormantDays > 30 && costCents > 500) {
        reasons.push(`Dormant key reactivation: ${Math.floor(dormantDays)} days inactive + ${costCents} cents (threshold: 30d + 500c)`)
        signals.push(FraudSignal.DORMANT_KEY)
        riskScore += 25
      }
    }

    // ── Signal 9: Unusual Amount Pattern ──────────────────────────────────────
    if (costCents > 0) {
      const amountsKey = `${counters}:amounts:${consumerId}:${toolId}`
      const recentAmounts = past ? past.amounts : await tryRedis(async () => {
        await redis.lpush(amountsKey, costCents)
        await redis.ltrim(amountsKey, 0, 19)
        await redis.expire(amountsKey, 86400) // 24h TTL
        const amounts = await redis.lrange<number>(amountsKey, 0, 19)
        return amounts
      })

      if (recentAmounts && recentAmounts.length >= 3) {
        // Compute median of prior amounts (excluding the newly pushed value)
        const priorAmounts = recentAmounts.slice(1) // exclude the one we just pushed
        if (priorAmounts.length >= 2) {
          const sorted = [...priorAmounts].sort((a, b) => a - b)
          const mid = Math.floor(sorted.length / 2)
          const median = sorted.length % 2 === 0
            ? (sorted[mid - 1] + sorted[mid]) / 2
            : sorted[mid]

          if (median > 0 && costCents > median * 5) {
            reasons.push(`Unusual amount: ${costCents} cents is >5x median ${median} cents`)
            signals.push(FraudSignal.UNUSUAL_AMOUNT)
            riskScore += 15
          }
        }
      }
    }

    // ── Signal 10: Chargeback History ─────────────────────────────────────────
    const chargebackKey = `fraud:chargebacks:${consumerId}`
    const hasChargeback = await tryRedis(async () => {
      const val = await redis.get<string>(chargebackKey)
      return val !== null
    })

    const chargebackFlagged = hasChargeback ?? memoryChargebacks.has(consumerId)

    if (chargebackFlagged) {
      reasons.push(`Chargeback history: consumer has previous chargeback on record`)
      signals.push(FraudSignal.CHARGEBACK_HISTORY)
      riskScore += 30
    }
  } catch {
    // If fraud detection itself fails, log and allow the request through
    logger.warn('fraud.detection_error', { consumerId, toolId, costCents, ip })
    return { flagged: false, reasons: [], signals: [], riskScore: 0 }
  }

  // Cap at 100
  riskScore = Math.min(riskScore, 100)

  return {
    flagged: riskScore >= 50,
    reasons,
    signals,
    riskScore,
  }
}

// ── What follows from a high score ──────────────────────────────────────────
export const REFUSED_SECONDS = REFUSED_MS / 1000
const WARNED_SECONDS = 24 * 60 * 60

/** Refuses the buyer's key checks until then. Redis may do this late, again or after a newer one: each deadline is an entry of
 * its own. Those that ended a minute ago or more are removed, since a buyer who is refused again and again keeps the key alive. */
export async function refuseKeyChecks(consumerId: string, until: number): Promise<void> {
  const key = `fraud:refused:${consumerId}`
  await getRedis().pipeline().zremrangebyscore(key, 0, Date.now() - REFUSED_SECONDS * 1000).zadd(key, { score: until, member: until }).expire(key, 2 * REFUSED_SECONDS).exec()
}

/** Whether Redis, a stored call or the stored refusal says so, since each may have missed it. Fails if the last two can't be read. A call is
 * scored within the minute that /sdk/meter can run, and the refusal lasts a minute from then: so only calls of the last two minutes matter. */
export async function areKeyChecksRefused(consumerId: string): Promise<boolean> {
  const refuses = sql`${invocations.createdAt} > now() - interval '2 minutes' AND ${invocations.metadata} #>> '{settlegrid,id}' = ${invocations.id}::text AND (${invocations.metadata} #> '{settlegrid,refusedUntil}' > to_jsonb(${Date.now()}::bigint) OR (${invocations.metadata} #>> '{settlegrid,fraudCheck,until}')::float8 > ${Date.now()}::float8)`
  const [inRedis, calls, isStored] = await Promise.all([
    tryRedis(() => getRedis().zcount(`fraud:refused:${consumerId}`, `(${Date.now()}`, '+inf')),
    db.select({ id: invocations.id }).from(invocations).where(and(eq(invocations.consumerId, consumerId), refuses)).limit(1),
    isRefusalStored(consumerId),
  ])
  return (inRedis ?? 0) > 0 || calls.length > 0 || isStored
}

/** True once a day per buyer: whether to send the warning email now. */
export async function claimDailyWarning(consumerId: string): Promise<boolean> {
  const [key, id] = [`fraud:warned:${consumerId}`, randomUUID()]
  const claimed = await tryRedis(async () => {
    if ((await getRedis().set(key, id, { ex: WARNED_SECONDS, nx: true })) === 'OK') return true
    // The client sends a command again if its answer is lost, so this call may have set the key itself.
    return (await getRedis().get<string>(key)) === id
  })
  // This server remembers its own warnings too, so that it doesn't send a second one when the store fails or comes back.
  return (claimed ?? true) && incrMemoryCount(key, WARNED_SECONDS * 1000) === 1
}

// ── Signal 7 helpers: Failed Auth Tracking ──────────────────────────────────

/**
 * Track a failed authentication attempt from an IP.
 * After 5 failures within 60s, the IP is blocked for 15 minutes.
 * If a consumer email is known, sends an account-locked notification.
 */
export async function trackFailedAuth(ip: string, consumerEmail?: string): Promise<void> {
  try {
    const redis = getRedis()
    const failKey = `fraud:auth-fail:${ip}`

    const count = await tryRedis(async () => {
      const pipeline = redis.pipeline()
      pipeline.incr(failKey)
      pipeline.expire(failKey, 60)
      const results = await pipeline.exec()
      return (results?.[0] as number) ?? null
    })

    if (count !== null && count > 5) {
      const blockKey = `fraud:ip-blocked:${ip}`
      await tryRedis(async () => {
        await redis.set(blockKey, '1', { ex: 900 }) // 15 min block
      })
      logger.warn('fraud.ip_blocked', { ip, failedAttempts: count })

      // Send account-locked email if the consumer is identifiable
      if (consumerEmail) {
        const template = accountLockedEmail(
          consumerEmail,
          ip,
          `${count} failed authentication attempts in 60 seconds`
        )
        sendEmail({ to: consumerEmail, subject: template.subject, html: template.html })
          .catch(() => { /* fire-and-forget — logged inside sendEmail */ })
      }
    }
  } catch {
    logger.warn('fraud.track_failed_auth_error', { ip })
  }
}

/**
 * Check if an IP is currently blocked due to excessive failed auth attempts.
 */
export async function isIpBlocked(ip: string): Promise<boolean> {
  try {
    const redis = getRedis()
    const blockKey = `fraud:ip-blocked:${ip}`
    const result = await tryRedis(async () => {
      const val = await redis.get<string>(blockKey)
      return val !== null
    })
    return result ?? false
  } catch {
    return false
  }
}

// ── Signal 11: Chargeback Flag ──────────────────────────────────────────────

/**
 * Flag a consumer as having a chargeback. Persists in Redis indefinitely.
 */
export async function flagChargeback(consumerId: string): Promise<void> {
  try {
    const redis = getRedis()
    const key = `fraud:chargebacks:${consumerId}`
    await tryRedis(async () => {
      await redis.set(key, '1') // no expiry — permanent flag
    })
    memoryChargebacks.add(consumerId)
    logger.info('fraud.chargeback_flagged', { consumerId })
  } catch {
    // Fallback: at least keep in memory
    memoryChargebacks.add(consumerId)
    logger.warn('fraud.chargeback_flag_error', { consumerId })
  }
}

/**
 * Check if a consumer has any chargeback history.
 */
export async function hasChargebackHistory(consumerId: string): Promise<boolean> {
  try {
    const redis = getRedis()
    const key = `fraud:chargebacks:${consumerId}`
    const result = await tryRedis(async () => {
      const val = await redis.get<string>(key)
      return val !== null
    })
    return result ?? memoryChargebacks.has(consumerId)
  } catch {
    return memoryChargebacks.has(consumerId)
  }
}

// ── Signal 12: Session Nesting Depth ────────────────────────────────────────

export interface SessionDepthResult {
  allowed: boolean
  depth: number
  riskScore: number
  signal?: FraudSignal
  reason?: string
}

/**
 * Check the nesting depth of a session. Depth >5 is rejected outright;
 * depth >3 adds risk score.
 */
export async function checkSessionDepth(sessionId: string): Promise<SessionDepthResult> {
  try {
    const redis = getRedis()
    const depthKey = `fraud:session-depth:${sessionId}`

    const depth = await tryRedis(async () => {
      const pipeline = redis.pipeline()
      pipeline.incr(depthKey)
      pipeline.expire(depthKey, 3600)
      const results = await pipeline.exec()
      return (results?.[0] as number) ?? null
    })

    const effectiveDepth = depth ?? (memorySessionDepths.get(sessionId) ?? 0) + 1
    if (depth === null) {
      memorySessionDepths.set(sessionId, effectiveDepth)
    }

    if (effectiveDepth > 5) {
      return {
        allowed: false,
        depth: effectiveDepth,
        riskScore: 100,
        signal: FraudSignal.SESSION_NESTING,
        reason: `Session nesting depth ${effectiveDepth} exceeds maximum (5)`,
      }
    }

    if (effectiveDepth > 3) {
      return {
        allowed: true,
        depth: effectiveDepth,
        riskScore: 15,
        signal: FraudSignal.SESSION_NESTING,
        reason: `Session nesting depth ${effectiveDepth} is elevated (threshold: 3)`,
      }
    }

    return { allowed: true, depth: effectiveDepth, riskScore: 0 }
  } catch {
    return { allowed: true, depth: 0, riskScore: 0 }
  }
}

/**
 * Clean up stale in-memory entries (call periodically or on timer).
 * Prevents unbounded memory growth.
 */
export function cleanupMemoryCounters(): void {
  const now = Date.now()
  for (const [key, entry] of memoryCounters) {
    if (entry.resetAt <= now) memoryCounters.delete(key)
  }
  // Duplicates older than 10s are safe to prune
  for (const [key, ts] of memoryDuplicates) {
    if (now - ts > 10_000) memoryDuplicates.delete(key)
  }
}
