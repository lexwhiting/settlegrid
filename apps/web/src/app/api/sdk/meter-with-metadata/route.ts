import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'
import { z } from 'zod'
import { eq, and, sql, inArray } from 'drizzle-orm'
import { db } from '@/lib/db'
import { tools, developers, consumerToolBalances, invocations, apiKeys } from '@/lib/db/schema'
import { successResponse, errorResponse, internalErrorResponse, parseBody } from '@/lib/api'
import { apiKeyHashCandidates } from '@/lib/crypto'
import { finishAfterReply } from '@/lib/after-reply'
import { admitCharge, notAdmitted, ownNotes } from '@/lib/key-checks'
import { logger } from '@/lib/logger'
import { sdkLimiter, checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { withCors, OPTIONS as corsOptions } from '@/lib/middleware/cors'
import { countInPeriod, leftInPeriodCents } from '../spending-limit'
import { admitCheckedKey, forgetCheckedKey, givePlaceBack } from '../checked-key'

export const maxDuration = 60
export { corsOptions as OPTIONS }


const meterWithMetadataSchema = z.object({
  toolSlug: z.string().min(1, 'Tool slug is required'),
  consumerId: z.string().uuid('Invalid consumer ID'),
  toolId: z.string().uuid('Invalid tool ID'),
  keyId: z.string().uuid('Invalid key ID'),
  method: z.string().min(1, 'Method is required').max(200),
  costCents: z.number().int().min(0, 'Cost must be non-negative'),
  latencyMs: z.number().int().min(0).optional(),
  metadata: z.record(z.unknown()).optional(),
})

const MAX_METADATA_BYTES = 1024

export const POST = withCors(async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)
    // One address can stand for a whole server, or several. The calls it reports have been
    // answered already, so a charge with a key that passed the key check is not refused for this limit.
    const { success: withinIpLimit } = await checkRateLimit(sdkLimiter, `sdk-meter-meta:${ip}`)
    const tooMany = () => errorResponse('Too many requests.', 429, 'RATE_LIMIT_EXCEEDED')
    const refuse = (...reason: [string, number, string]) => (withinIpLimit ? errorResponse(...reason) : tooMany())
    const rawKey = request.headers.get('x-api-key')
    const place = withinIpLimit ? null : await admitCheckedKey(rawKey, ip)
    if (!withinIpLimit && !place) return tooMany()

    const body = await parseBody(request, meterWithMetadataSchema)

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
        lastUsedAt: apiKeys.lastUsedAt,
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

    // Validate metadata size if provided
    if (body.metadata !== undefined) {
      const metadataStr = JSON.stringify(body.metadata)
      if (new TextEncoder().encode(metadataStr).length > MAX_METADATA_BYTES) {
        return errorResponse(
          `Metadata must not exceed ${MAX_METADATA_BYTES} bytes.`,
          400,
          'METADATA_TOO_LARGE'
        )
      }
    }

    // If costCents is 0, skip balance deduction but still record the invocation
    if (body.costCents === 0) {
      // Nothing is lost when a call that costs nothing isn't recorded, so the limit holds for it.
      if (!withinIpLimit) return tooMany()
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
          isTest: false,
          metadata: body.metadata ?? null,
        })
        .returning({ id: invocations.id })

      // Increment tool invocation count
      await db
        .update(tools)
        .set({
          totalInvocations: sql`${tools.totalInvocations} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(tools.id, body.toolId))

      return successResponse({
        success: true,
        remainingBalanceCents: 0,
        costCents: 0,
        invocationId: invocation.id,
      })
    }

    // Get the tool's developerId for crediting
    const [toolDev] = await db
      .select({
        developerId: tools.developerId,
      })
      .from(tools)
      .where(eq(tools.id, body.toolId))
      .limit(1)

    if (!toolDev) {
      return errorResponse('Tool not found.', 404, 'NOT_FOUND')
    }

    // The consumer's deduction, within their spending limit, the call record, the tool's
    // totals and the developer's credit are settled in one transaction, or not at all, in
    // the same order as /sdk/meter.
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
      if (costCents > leftInPeriodCents(held)) return 'BUDGET_EXCEEDED' as const
      if (!held || held.balanceCents < costCents) return 'INSUFFICIENT_CREDITS' as const

      const admission = await admitCharge(tx, consumerId, body.keyId, keyRow.lastUsedAt)
      if (admission.refused) return admission.refused
      const id = randomUUID()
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
          isTest: false,
          metadata: { ...body.metadata, ...ownNotes(id, admission.notes) },
        })
        .returning({ id: invocations.id })

      const remainingBalanceCents = held.balanceCents - costCents
      await tx
        .update(consumerToolBalances)
        .set({ balanceCents: remainingBalanceCents, ...countInPeriod(held, costCents) })
        .where(heldForTool)

      await tx
        .update(tools)
        .set({
          totalInvocations: sql`${tools.totalInvocations} + 1`,
          totalRevenueCents: sql`${tools.totalRevenueCents} + ${costCents}`,
          updatedAt: new Date(),
        })
        .where(eq(tools.id, toolId))

      // The developer receives the full cost at invocation time. The progressive take is
      // calculated on calendar-month earnings and deducted at payout time
      // (lib/payouts/process.ts). See lib/pricing.ts
      await tx
        .update(developers)
        .set({
          balanceCents: sql`${developers.balanceCents} + ${costCents}`,
          updatedAt: new Date(),
        })
        .where(eq(developers.id, toolDev.developerId))

      return { invocationId: invocation.id, remainingBalanceCents, checkAgain: admission.checkAgain }
    })
    if (typeof charge === 'string') logger.warn('sdk.charge_refused', { toolId, consumerId, costCents, code: charge })
    if (charge === 'KEY_CHECK_REQUIRED' || charge === 'FRAUD_DETECTED') return notAdmitted(charge)
    if (charge === 'BUDGET_EXCEEDED') return errorResponse('Spending budget exceeded for this billing period.', 402, charge)
    if (charge === 'INSUFFICIENT_CREDITS') return errorResponse('Insufficient credits.', 402, charge)
    // The money has moved: whatever Redis does now must not hold up the reply, or the caller could send the charge again.
    if (place) finishAfterReply('sdk.give_place_back', givePlaceBack(place))

    return successResponse({
      success: true,
      remainingBalanceCents: charge.remainingBalanceCents,
      costCents,
      invocationId: charge.invocationId,
      ...(charge.checkAgain ? { rateLimited: true } : {}), // see /sdk/meter
    })
  } catch (error) {
    return internalErrorResponse(error)
  }
})
