import { NextRequest } from 'next/server'
import { z } from 'zod'
import { eq, and, inArray } from 'drizzle-orm'
import { db } from '@/lib/db'
import { apiKeys, tools, consumers, consumerToolBalances, developers } from '@/lib/db/schema'
import { apiKeyHashCandidates } from '@/lib/crypto'
import { parseBody, successResponse, errorResponse, internalErrorResponse } from '@/lib/api'
import { sdkLimiter, checkRateLimit, checkTieredRateLimit, getClientIp } from '@/lib/rate-limit'
import { isIpInAllowlist } from '@/lib/ip-validation'
import { areKeyChecksRefused, isIpBlocked, trackFailedAuth } from '@/lib/fraud'
import { withCors, OPTIONS as corsOptions } from '@/lib/middleware/cors'
import { spendablePerCallCents } from '../general-credit'
import { leftInPeriodCents } from '../spending-limit'
import { rememberCheckedKey } from '../checked-key'
import { waitASecond } from '@/lib/after-reply'

export const maxDuration = 60
export { corsOptions as OPTIONS }


const validateKeySchema = z.object({
  apiKey: z.string().min(1, 'API key is required'),
  toolSlug: z.string().min(1, 'Tool slug is required'),
})

export const POST = withCors(async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)

    // Check if IP is blocked due to excessive failed auth attempts
    const blocked = await isIpBlocked(ip)
    if (blocked) {
      return errorResponse('Too many failed attempts. Try again later.', 429, 'IP_BLOCKED')
    }

    // Fast global rate limit guard
    const rateLimit = await checkRateLimit(sdkLimiter, `sdk-validate:${ip}`)
    if (!rateLimit.success) {
      return errorResponse('Too many requests.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    const body = await parseBody(request, validateKeySchema)

    const keyHashes = apiKeyHashCandidates(body.apiKey, 'live')

    // Single query: look up the key, join with tool to verify slug + active status
    const results = await db
      .select({
        keyId: apiKeys.id,
        keyStatus: apiKeys.status,
        consumerId: apiKeys.consumerId,
        toolId: apiKeys.toolId,
        toolSlug: tools.slug,
        toolStatus: tools.status,
        ipAllowlist: apiKeys.ipAllowlist,
        isTestKey: apiKeys.isTestKey,
        developerId: tools.developerId,
        pricingConfig: tools.pricingConfig,
        generalBalanceCents: consumers.globalBalanceCents,
      })
      .from(apiKeys)
      .innerJoin(tools, eq(apiKeys.toolId, tools.id))
      .innerJoin(consumers, eq(apiKeys.consumerId, consumers.id))
      .where(inArray(apiKeys.keyHash, keyHashes))
      .limit(1)

    if (results.length === 0) {
      // Track failed auth attempt for IP-based blocking
      trackFailedAuth(ip).catch(() => {})
      return successResponse({ valid: false, reason: 'Invalid API key.' })
    }

    const row = results[0]

    if (row.keyStatus !== 'active') {
      trackFailedAuth(ip).catch(() => {})
      return successResponse({ valid: false, reason: 'API key has been revoked.' })
    }

    if (row.toolSlug !== body.toolSlug) {
      trackFailedAuth(ip).catch(() => {})
      return successResponse({ valid: false, reason: 'API key does not match the specified tool.' })
    }

    if (row.toolStatus !== 'active') {
      trackFailedAuth(ip).catch(() => {})
      return successResponse({ valid: false, reason: 'Tool is not active.' })
    }

    // Check IP allowlist
    const allowlist = row.ipAllowlist as string[] | null
    if (allowlist && allowlist.length > 0) {
      if (!isIpInAllowlist(ip, allowlist)) {
        return successResponse({ valid: false, reason: 'IP_NOT_ALLOWED' })
      }
    }

    // Look up developer tier for tiered rate limiting
    const [dev] = await db
      .select({ tier: developers.tier, isFoundingMember: developers.isFoundingMember })
      .from(developers)
      .where(eq(developers.id, row.developerId))
      .limit(1)

    const tier = dev?.tier ?? 'free'

    // Apply tiered rate limit, to key checks and to the calls that /sdk/meter counts.
    // A buyer over the limit is refused here, before the tool runs.
    const [checks, calls, isSuspicious] = await Promise.all([
      checkTieredRateLimit(`sdk-validate:${row.consumerId}`, tier, 'sdk', dev?.isFoundingMember),
      checkTieredRateLimit(`sdk-meter:${row.consumerId}`, tier, 'sdk', dev?.isFoundingMember, { count: false }),
      waitASecond('sdk.are_key_checks_refused', areKeyChecksRefused(row.consumerId), false),
      rememberCheckedKey(body.apiKey, row.consumerId),
    ])
    if (isSuspicious) {
      return errorResponse('Request blocked due to suspicious activity.', 429, 'FRAUD_DETECTED')
    }
    if (!checks.success || !calls.success) {
      return errorResponse('Too many requests for your plan tier.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    // For test keys, return unlimited virtual balance
    if (row.isTestKey) {
      // Update lastUsedAt in the background (non-blocking)
      db.update(apiKeys)
        .set({ lastUsedAt: new Date() })
        .where(eq(apiKeys.id, row.keyId))
        .then(() => {})
        .catch(() => {})

      return successResponse({
        valid: true,
        consumerId: row.consumerId,
        toolId: row.toolId,
        keyId: row.keyId,
        balanceCents: 999999,
        isTestKey: true,
      })
    }

    // Get consumer balance for this tool
    const [balance] = await db
      .select({
        balanceCents: consumerToolBalances.balanceCents,
        limitCents: consumerToolBalances.spendingLimitCents,
        period: consumerToolBalances.spendingLimitPeriod,
        spentCents: consumerToolBalances.currentPeriodSpendCents,
        resetAt: consumerToolBalances.periodResetAt,
      })
      .from(consumerToolBalances)
      .where(
        and(
          eq(consumerToolBalances.consumerId, row.consumerId),
          eq(consumerToolBalances.toolId, row.toolId)
        )
      )
      .limit(1)

    // What one call may cost: credit held for this tool, or general credit up
    // to the tool's published price (the same two sources /sdk/meter charges), and
    // never more than the buyer's spending limit leaves. The SDK compares this with
    // the price, so a call that /sdk/meter would refuse is refused before the tool runs.
    const balanceCents = Math.min(
      spendablePerCallCents({
        toolBalanceCents: balance?.balanceCents ?? 0,
        generalBalanceCents: row.generalBalanceCents,
        pricingConfig: row.pricingConfig,
      }),
      leftInPeriodCents(balance),
    )

    // Update lastUsedAt in the background (non-blocking)
    db.update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(apiKeys.id, row.keyId))
      .then(() => {})
      .catch(() => {})

    return successResponse({
      valid: true,
      consumerId: row.consumerId,
      toolId: row.toolId,
      keyId: row.keyId,
      balanceCents,
      isTestKey: false,
    })
  } catch (error) {
    return internalErrorResponse(error)
  }
})
