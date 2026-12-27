import { NextRequest } from 'next/server'
import { z } from 'zod'
import { eq, and, sql, inArray } from 'drizzle-orm'
import { db } from '@/lib/db'
import { tools, developers, consumerToolBalances, invocations, apiKeys } from '@/lib/db/schema'
import { successResponse, errorResponse, internalErrorResponse, parseBody } from '@/lib/api'
import { apiKeyHashCandidates } from '@/lib/crypto'
import { sdkLimiter, checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { withCors, OPTIONS as corsOptions } from '@/lib/middleware/cors'
import { countInPeriod, leftInPeriodCents } from '../spending-limit'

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
    const rateLimit = await checkRateLimit(sdkLimiter, `sdk-meter-meta:${ip}`)
    if (!rateLimit.success) {
      return errorResponse('Too many requests.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    const body = await parseBody(request, meterWithMetadataSchema)

    // ── Authenticate + bind: require the presented API key and verify it owns
    //    the (consumerId, toolId, keyId) the body claims, BEFORE any billing effect.
    //    Mirrors proxy/[slug] authenticateProxyRequest (hashApiKey -> active-key row). ──
    const rawKey = request.headers.get('x-api-key')
    if (!rawKey || rawKey.length < 16) {
      return errorResponse('API key required. Provide x-api-key header.', 401, 'API_KEY_REQUIRED')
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
      return errorResponse('Invalid API key.', 401, 'INVALID_API_KEY')
    }
    // Single generic 403 on any identity mismatch — does NOT leak which field was wrong.
    if (
      keyRow.id !== body.keyId ||
      keyRow.consumerId !== body.consumerId ||
      keyRow.toolId !== body.toolId
    ) {
      return errorResponse('API key does not match the request.', 403, 'KEY_BINDING_MISMATCH')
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

    // Progressive take rate — developer receives full costCents at invocation time.
    // Platform take is calculated on calendar-month earnings and deducted at payout
    // time (lib/payouts/process.ts). See lib/pricing.ts
    const developerShareCents = body.costCents

    // 1. Deduct from the consumer's credit for this tool, within their spending limit.
    // The row stays locked until the deduction is stored, as in /sdk/meter, so
    // overlapping calls are checked one after another.
    const heldForTool = and(
      eq(consumerToolBalances.consumerId, body.consumerId),
      eq(consumerToolBalances.toolId, body.toolId),
    )
    const charge = await db.transaction(async (tx) => {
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
      if (body.costCents > leftInPeriodCents(held)) return 'BUDGET_EXCEEDED' as const
      if (!held || held.balanceCents < body.costCents) return 'INSUFFICIENT_CREDITS' as const

      const remainingBalanceCents = held.balanceCents - body.costCents
      await tx
        .update(consumerToolBalances)
        .set({ balanceCents: remainingBalanceCents, ...countInPeriod(held, body.costCents) })
        .where(heldForTool)
      return { remainingBalanceCents }
    })
    if (charge === 'BUDGET_EXCEEDED') return errorResponse('Spending budget exceeded for this billing period.', 402, charge)
    if (charge === 'INSUFFICIENT_CREDITS') return errorResponse('Insufficient credits.', 402, charge)

    // 2. Increment tool totalInvocations and totalRevenueCents
    await db
      .update(tools)
      .set({
        totalInvocations: sql`${tools.totalInvocations} + 1`,
        totalRevenueCents: sql`${tools.totalRevenueCents} + ${body.costCents}`,
        updatedAt: new Date(),
      })
      .where(eq(tools.id, body.toolId))

    // 3. Add developer share to developer balance
    await db
      .update(developers)
      .set({
        balanceCents: sql`${developers.balanceCents} + ${developerShareCents}`,
        updatedAt: new Date(),
      })
      .where(eq(developers.id, toolDev.developerId))

    // 4. Insert invocation record with metadata
    const [invocation] = await db
      .insert(invocations)
      .values({
        toolId: body.toolId,
        consumerId: body.consumerId,
        apiKeyId: body.keyId,
        method: body.method,
        costCents: body.costCents,
        latencyMs: body.latencyMs ?? null,
        status: 'success',
        isTest: false,
        metadata: body.metadata ?? null,
      })
      .returning({ id: invocations.id })

    return successResponse({
      success: true,
      remainingBalanceCents: charge.remainingBalanceCents,
      costCents: body.costCents,
      invocationId: invocation.id,
    })
  } catch (error) {
    return internalErrorResponse(error)
  }
})
