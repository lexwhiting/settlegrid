import { createHash, randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'
import { z } from 'zod'
import { eq, and, sql, inArray } from 'drizzle-orm'
import { db } from '@/lib/db'
import { tools, developers, consumers, consumerToolBalances, invocations, apiKeys, referrals } from '@/lib/db/schema'
import { successResponse, errorResponse, internalErrorResponse, parseBody } from '@/lib/api'
import { apiKeyHashCandidates } from '@/lib/crypto'
import { sdkLimiter, checkRateLimit, checkTieredRateLimit, getClientIp } from '@/lib/rate-limit'
import { invalidateBalanceCache, syncBudgetToRedis } from '@/lib/metering'
import { tryRedis } from '@/lib/redis'
import { areKeyChecksRefused, claimDailyWarning, detectFraud, refuseKeyChecks } from '@/lib/fraud'
import { flagCharge, storeFlagIfWaiting } from '@/lib/fraud-flags'
import { logger } from '@/lib/logger'
import { withCors, OPTIONS as corsOptions } from '@/lib/middleware/cors'
import { suspiciousActivityEmail } from '@/lib/email'
import { sendNotificationEmail } from '@/lib/notifications'
import { finishAfterReply, waitASecond } from '@/lib/after-reply'
import { publishedCallPriceCents } from '../general-credit'
import { countInPeriod, leftInPeriodCents } from '../spending-limit'
import { admitCheckedKey, forgetCheckedKey, givePlaceBack } from '../checked-key'

export const maxDuration = 60
export { corsOptions as OPTIONS }


const meterSchema = z.object({
  toolSlug: z.string().min(1, 'Tool slug is required'),
  consumerId: z.string().uuid('Invalid consumer ID'),
  toolId: z.string().uuid('Invalid tool ID'),
  keyId: z.string().uuid('Invalid key ID'),
  method: z.string().min(1, 'Method is required').max(200),
  costCents: z.number().int().min(0, 'Cost must be non-negative'),
  latencyMs: z.number().int().min(0).optional(),
  isTestKey: z.boolean().optional(),
  referralCode: z.string().optional(),
  // Same value on every retry of one call, so the call is charged once.
  idempotencyKey: z.string().min(8).max(200).optional(),
})

/** Thrown inside the charge transaction, so that nothing it wrote is kept. */
class ChargeRefused extends Error {
  constructor(readonly code: 'BUDGET_EXCEEDED' | 'INSUFFICIENT_CREDITS') {
    super(code)
  }
}

/**
 * One invocation id per API key and idempotency key. A repeat of the call then
 * meets the invocations primary key instead of being stored and charged again.
 */
function invocationIdFor(keyId: string, idempotencyKey: string): string {
  const hex = createHash('sha256').update(`${keyId}:${idempotencyKey}`).digest('hex')
  return hex.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
}

export const POST = withCors(async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)

    // One address can stand for a whole server, or several. The calls it reports have been
    // answered already, so a charge with a key that passed the key check is not refused for this limit.
    const { success: withinIpLimit } = await checkRateLimit(sdkLimiter, `sdk-meter:${ip}`)
    const tooMany = () => errorResponse('Too many requests.', 429, 'RATE_LIMIT_EXCEEDED')
    const refuse = (...reason: [string, number, string]) => (withinIpLimit ? errorResponse(...reason) : tooMany())
    const rawKey = request.headers.get('x-api-key')
    const place = withinIpLimit ? null : await admitCheckedKey(rawKey, ip)
    if (!withinIpLimit && !place) return tooMany()

    const body = await parseBody(request, meterSchema)

    // ── Authenticate + bind: require the presented API key and verify it owns
    //    the (consumerId, toolId, keyId) the body claims, BEFORE any billing effect.
    //    Mirrors proxy/[slug] authenticateProxyRequest (hashApiKey -> active-key row). ──
    if (!rawKey || rawKey.length < 16) {
      return refuse('API key required. Provide x-api-key header.', 401, 'API_KEY_REQUIRED')
    }
    const [keyRow] = await db
      .select({
        id: apiKeys.id,
        consumerId: apiKeys.consumerId,
        toolId: apiKeys.toolId,
        status: apiKeys.status,
      })
      .from(apiKeys)
      .where(inArray(apiKeys.keyHash, apiKeyHashCandidates(rawKey, 'live')))
      .limit(1)
    if (!keyRow || keyRow.status !== 'active') {
      if (!withinIpLimit) await forgetCheckedKey(rawKey)
      return refuse('Invalid API key.', 401, 'INVALID_API_KEY')
    }
    // Single generic 403 on any identity mismatch — does NOT leak which field was wrong.
    if (
      keyRow.id !== body.keyId ||
      keyRow.consumerId !== body.consumerId ||
      keyRow.toolId !== body.toolId
    ) {
      return refuse('API key does not match the request.', 403, 'KEY_BINDING_MISMATCH')
    }

    // ── Look up developer tier for tiered rate limiting ─────────────────────
    const [toolDev] = await db
      .select({
        developerId: tools.developerId,
        developerTier: developers.tier,
        developerIsFoundingMember: developers.isFoundingMember,
        pricingConfig: tools.pricingConfig,
      })
      .from(tools)
      .innerJoin(developers, eq(tools.developerId, developers.id))
      .where(eq(tools.id, body.toolId))
      .limit(1)

    if (!toolDev) {
      return errorResponse('Tool not found.', 404, 'NOT_FOUND')
    }

    // Counts a call towards the plan's limit, which /validate-key applies before the tool runs.
    const isWithinPlan = async (...options: [] | [{ count: false }]) => {
      const tier = toolDev.developerTier ?? 'free'
      return (await checkTieredRateLimit(`sdk-meter:${body.consumerId}`, tier, 'sdk', toolDev.developerIsFoundingMember, ...options)).success
    }
    // Nothing is lost when a call that costs nothing isn't recorded, so the limits hold for it.
    const isFreeCallRefused = async () => !withinIpLimit || !(await isWithinPlan())

    // ── Test mode: skip all billing, record invocation with isTest=true ───────
    if (body.isTestKey) {
      // Verify the key is actually a test key (don't trust client blindly)
      const [keyRecord] = await db
        .select({ isTestKey: apiKeys.isTestKey })
        .from(apiKeys)
        .where(eq(apiKeys.id, body.keyId))
        .limit(1)

      if (keyRecord?.isTestKey) {
        if (await isFreeCallRefused()) return tooMany()
        // Record invocation but don't charge
        const [invocation] = await db
          .insert(invocations)
          .values({
            toolId: body.toolId,
            consumerId: body.consumerId,
            apiKeyId: body.keyId,
            method: body.method,
            costCents: 0,
            latencyMs: body.latencyMs ?? null,
            status: 'success',
            isTest: true,
          })
          .returning({ id: invocations.id })

        // Increment tool invocation count (but not revenue)
        await db
          .update(tools)
          .set({
            totalInvocations: sql`${tools.totalInvocations} + 1`,
            updatedAt: sql`${new Date().toISOString()}::timestamptz`,
          })
          .where(eq(tools.id, body.toolId))

        return successResponse({
          success: true,
          remainingBalanceCents: 999999,
          costCents: 0,
          invocationId: invocation.id,
          billed: false,
          reason: 'TEST_MODE',
        })
      }
      // If key is not actually a test key, fall through to normal billing
    }

    // If costCents is 0, skip balance deduction but still record the invocation
    if (body.costCents === 0) {
      if (await isFreeCallRefused()) return tooMany()
      const [invocation] = await db
        .insert(invocations)
        .values({
          toolId: body.toolId,
          consumerId: body.consumerId,
          apiKeyId: body.keyId,
          method: body.method,
          costCents: 0,
          latencyMs: body.latencyMs ?? null,
          status: 'success',
          referralCode: body.referralCode ?? null,
        })
        .returning({ id: invocations.id })

      // Increment tool invocation count
      await db
        .update(tools)
        .set({
          totalInvocations: sql`${tools.totalInvocations} + 1`,
          updatedAt: sql`${new Date().toISOString()}::timestamptz`,
        })
        .where(eq(tools.id, body.toolId))

      return successResponse({
        success: true,
        remainingBalanceCents: 0,
        costCents: 0,
        invocationId: invocation.id,
      })
    }

    // Look up key creation date and last-used date for fraud signals
    const [keyInfo] = await db
      .select({ createdAt: apiKeys.createdAt, lastUsedAt: apiKeys.lastUsedAt })
      .from(apiKeys)
      .where(eq(apiKeys.id, body.keyId))
      .limit(1)

    // ── Charge ────────────────────────────────────────────────────────────────
    // Always from the stored balances, which the proxy and top-ups also change.
    // The spending limit, the buyer's debit, the developer's credit, a referral
    // commission and the invocation are settled in one transaction, or not at all.
    const { consumerId, toolId, costCents } = body
    const heldForTool = and(eq(consumerToolBalances.consumerId, consumerId), eq(consumerToolBalances.toolId, toolId))
    const charge = await db.transaction(async (tx) => {
      // Locked until commit, so overlapping calls are checked one after another.
      const [held] = await tx
        .select({
          balanceCents: consumerToolBalances.balanceCents,
          limitCents: consumerToolBalances.spendingLimitCents,
          period: consumerToolBalances.spendingLimitPeriod,
          spentCents: consumerToolBalances.currentPeriodSpendCents,
          resetAt: consumerToolBalances.periodResetAt,
        })
        .from(consumerToolBalances)
        .where(heldForTool)
        .for('update')
      // Same order as the proxy: credit held for the tool, then general credit.
      const fromTool = !!held && held.balanceCents >= costCents
      const [general] = fromTool
        ? []
        : await tx
            .select({ cents: consumers.globalBalanceCents })
            .from(consumers)
            .where(eq(consumers.id, consumerId))
            .for('no key update')
      const remainingBalanceCents = (fromTool ? held.balanceCents : (general?.cents ?? 0)) - costCents

      // Stored before any money moves, so a repeated call stops here.
      const id = body.idempotencyKey ? invocationIdFor(body.keyId, body.idempotencyKey) : randomUUID()
      const [invocation] = await tx
        .insert(invocations)
        .values({
          id,
          toolId,
          consumerId,
          apiKeyId: body.keyId,
          method: body.method,
          costCents,
          latencyMs: body.latencyMs ?? null,
          status: 'success',
          referralCode: body.referralCode ?? null,
          metadata: {
            // Same marker the proxy records for a call paid from general credit.
            ...(fromTool ? {} : { collectedFrom: 'global' }),
            // For the reply to a repeat of this call.
            ...(body.idempotencyKey ? { remainingBalanceCents } : {}),
          },
        })
        .onConflictDoNothing({ target: invocations.id })
        .returning({ id: invocations.id })

      if (!invocation) {
        const [first] = await tx.select().from(invocations).where(eq(invocations.id, id))
        if (first?.method !== body.method || first.costCents !== costCents) return 'KEY_REUSED' as const
        const stored = first.metadata as { remainingBalanceCents?: number } | null
        return { id, remainingBalanceCents: stored?.remainingBalanceCents ?? 0, isFlagged: first.isFlagged, isRepeat: true }
      }

      if (held) {
        if (costCents > leftInPeriodCents(held)) throw new ChargeRefused('BUDGET_EXCEEDED')
        await tx
          .update(consumerToolBalances)
          .set({
            ...(fromTool ? { balanceCents: remainingBalanceCents } : {}),
            ...countInPeriod(held, costCents),
          })
          .where(heldForTool)
      }
      if (!fromTool) {
        const allowed = costCents <= publishedCallPriceCents(toolDev.pricingConfig) && remainingBalanceCents >= 0
        if (!allowed) throw new ChargeRefused('INSUFFICIENT_CREDITS')
        await tx.update(consumers).set({ globalBalanceCents: remainingBalanceCents }).where(eq(consumers.id, consumerId))
      }

      // Increment tool totalInvocations and totalRevenueCents
      const now = new Date()
      await tx
        .update(tools)
        .set({
          totalInvocations: sql`${tools.totalInvocations} + 1`,
          totalRevenueCents: sql`${tools.totalRevenueCents} + ${body.costCents}`,
          updatedAt: sql`${now.toISOString()}::timestamptz`,
        })
        .where(eq(tools.id, body.toolId))

      // Add developer share (gross — progressive take is applied at payout time)
      await tx
        .update(developers)
        .set({
          balanceCents: sql`${developers.balanceCents} + ${body.costCents}`,
          updatedAt: sql`${now.toISOString()}::timestamptz`,
        })
        .where(eq(developers.id, toolDev.developerId))

      if (body.referralCode) {
        const commission = sql`(${costCents}::bigint * ${referrals.commissionPct} / 100)::int`
        await tx
          .update(referrals)
          .set({ totalEarnedCents: sql`${referrals.totalEarnedCents} + ${commission}` })
          .where(and(eq(referrals.referralCode, body.referralCode), eq(referrals.status, 'active')))
      }

      return { id, remainingBalanceCents, isFlagged: false, isRepeat: false }
    }).catch((err: unknown) => {
      if (err instanceof ChargeRefused) return err.code
      throw err
    })

    if (typeof charge === 'string') logger.warn('sdk.charge_refused', { toolId, consumerId, costCents, code: charge })
    if (charge === 'BUDGET_EXCEEDED') return errorResponse('Spending budget exceeded for this billing period.', 402, charge)
    if (charge === 'INSUFFICIENT_CREDITS') return errorResponse('Insufficient credits.', 402, charge)
    if (charge === 'KEY_REUSED') {
      return errorResponse('This idempotency key was used for a different call.', 409, 'IDEMPOTENCY_KEY_REUSED')
    }

    // The money has moved: whatever Redis does now must not hold up the reply, or the caller could send the charge again.
    if (place && !charge.isRepeat) finishAfterReply('sdk.give_place_back', givePlaceBack(place))

    // The call was answered before this request, so it is charged above the limit too. It is
    // counted once it is charged: refused charges and repeats must not use up the limit.
    const counting = waitASecond('sdk.count_call', charge.isRepeat ? isWithinPlan({ count: false }) : isWithinPlan(), true)

    // ── Fraud detection ──────────────────────────────────────────────────────
    // Scores calls that moved money, once each. Requests that are refused, or that repeat
    // a charge, cost nothing to send, so they must not count against the buyer.
    const scoreCall = async () => {
      const fraudResult = await detectFraud({
        consumerId: body.consumerId,
        toolId: body.toolId,
        costCents: body.costCents,
        ip,
        keyId: body.keyId,
        keyCreatedAt: keyInfo?.createdAt ? new Date(keyInfo.createdAt) : undefined,
        keyLastUsedAt: keyInfo?.lastUsedAt ? new Date(keyInfo.lastUsedAt) : null,
        method: body.method,
      })

      if (fraudResult.flagged) charge.isFlagged = true
      const flagging = fraudResult.flagged ? flagCharge(charge.id) : undefined

      // If risk score > 95, refuse the buyer's next key checks, before the tool runs
      const isSuspicious = fraudResult.riskScore > 95
      if (isSuspicious) {
        logger.warn('fraud.key_checks_refused', {
          consumerId: body.consumerId,
          toolId: body.toolId,
          costCents: body.costCents,
          ip,
          riskScore: fraudResult.riskScore,
          reasons: fraudResult.reasons,
        })
        await refuseKeyChecks(body.consumerId)
      }

      // If risk score > 80, log warning but allow + notify consumer, once a day
      if (fraudResult.riskScore > 80) {
        logger.warn('fraud.flagged', {
          consumerId: body.consumerId,
          toolId: body.toolId,
          costCents: body.costCents,
          ip,
          riskScore: fraudResult.riskScore,
          reasons: fraudResult.reasons,
        })

        // Notify the consumer about suspicious activity after the reply (critical — not subject to preferences)
        const warning = claimDailyWarning(body.consumerId)
          .then((isFirstToday) =>
            isFirstToday
              ? db.select({ email: consumers.email }).from(consumers).where(eq(consumers.id, body.consumerId)).limit(1)
              : []
          )
          .then(async ([consumer]) => {
            if (consumer?.email) {
              const tmpl = suspiciousActivityEmail(consumer.email, fraudResult.reasons, fraudResult.riskScore)
              await sendNotificationEmail({
                developerId: toolDev.developerId,
                eventKey: 'suspicious_activity',
                email: consumer.email,
                subject: tmpl.subject,
                html: tmpl.html,
                critical: true,
              })
            }
          })
        finishAfterReply('sdk.fraud_warning', warning)
      }
      await flagging
      return isSuspicious
    }
    // A repeat gets the same answer without raising the score: the caller may have missed the first one.
    const lookAgain = async () => {
      const [isRefused, wasWaiting] = await Promise.all([areKeyChecksRefused(consumerId), storeFlagIfWaiting(charge.id)])
      if (wasWaiting) charge.isFlagged = true
      return isRefused
    }
    const scoring = waitASecond('sdk.fraud_check', charge.isRepeat ? lookAgain() : scoreCall(), false)
    const [isWithinLimit, isSuspicious] = await Promise.all([counting, scoring])

    // Nothing reads the balance and limit saved in Redis any more. Clear them, so an
    // earlier version (mid-deploy, or restored) starts again from the stored values.
    finishAfterReply(
      'sdk.clear_saved_balance',
      tryRedis(() =>
        Promise.all([
          invalidateBalanceCache(consumerId, toolId),
          syncBudgetToRedis(consumerId, toolId, null, 0, null),
        ]),
      ),
    )

    // Fire-and-forget: mark tool as verified after first real invocation
    markToolVerified(body.toolId)

    return successResponse({
      success: true,
      remainingBalanceCents: charge.remainingBalanceCents,
      costCents: body.costCents,
      invocationId: charge.id,
      isFlagged: charge.isFlagged || undefined,
      // Tells the SDK to check the key again before it runs the next call.
      ...(!isWithinLimit || isSuspicious ? { rateLimited: true } : {}),
    })
  } catch (error) {
    return internalErrorResponse(error)
  }
})

/**
 * Fire-and-forget: set verified = true on a tool after its first real (non-test) invocation.
 * Uses a conditional update so it only writes once (when verified is still false).
 */
function markToolVerified(toolId: string): void {
  db.update(tools)
    .set({ verified: true })
    .where(and(eq(tools.id, toolId), eq(tools.verified, false)))
    .then(() => {})
    .catch(() => {})
}
