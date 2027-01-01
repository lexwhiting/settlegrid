/**
 * AP2 facilitator — settle route (P5 kernel-dispatch, Tier 1).
 *
 * Called by the SDK dispatch kernel's `handleFacilitatorProtocol` as
 * `POST ${apiUrl}/api/ap2/settle` with
 *   { toolSlug, paymentContext, handlerResult, latencyMs, method }
 * and expects a RAW SettlementResult body (status / operationId / costCents
 * / metadata) — see packages/mcp/src/kernel.ts `validateSettlementResult`.
 *
 * AP2 has no external settlement-rail call: the VDC IS the payment
 * authorization. "Settle" here re-validates the credential (verify-first,
 * mirroring /api/x402/settle) and returns the canonical SettlementResult
 * the adapter formats for the consumer. Each credential settles one call; its
 * entry in the unified ledger is what a second use is refused by.
 *
 * Money-safety: identical to the verify route — the demo reaches the
 * /api/demo/sandbox stub, never this route.
 */
import { NextRequest } from 'next/server'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { randomUUID } from 'crypto'
import { resolveOperationCost } from '@settlegrid/mcp'
import { parseBody, successResponse, errorResponse, internalErrorResponse } from '@/lib/api'
import { apiLimiter, checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { withCors, OPTIONS as corsOptions } from '@/lib/middleware/cors'
import { isAp2Enabled, isAp2SettlementEnabled } from '@/lib/env'
import { ap2TransactionId, validateAp2CredentialString } from '@/lib/ap2-proxy'
import { db } from '@/lib/db'
import { tools } from '@/lib/db/schema'
import { logger } from '@/lib/logger'
import { findSameSettlement, recordSettlementOnce } from '@/lib/settlement/ledger'
// V-N3-log-redaction — `operationId` here is a synthetic randomUUID /
// VDC transactionId (NOT a payer-bearing op_id); `redactOpId` passes it through
// unchanged while satisfying the no-raw-op_id guard.
import { redactOpId } from '@/lib/settlement/log-redaction'

export const runtime = 'nodejs'
export const maxDuration = 60
export { corsOptions as OPTIONS }

const settleSchema = z.object({
  toolSlug: z.string().min(1).max(200),
  method: z.string().min(1).max(200),
  latencyMs: z.number().nonnegative().optional(),
  // A random value for this call, made by the tool's server, never taken from its caller. With it,
  // the server can ask again if it got no answer. Without it, the second request is a second use.
  idempotencyKey: z.string().min(16).max(200).optional(),
  paymentContext: z
    .object({
      payment: z.object({ proof: z.string().optional() }).passthrough(),
    })
    .passthrough(),
  // Accepted for contract-completeness; AP2 cost is the tool's registered
  // per-invocation price, not handler-derived, so this is not read.
  handlerResult: z.unknown().optional(),
})

/**
 * See the identical helper in ../verify/route.ts. Inlined (not shared via a
 * lib) to match the repo's existing per-route cost-resolution pattern
 * (`getCostCents` is route-local in the proxy handler too).
 */
function resolveCostCents(pricingConfig: unknown, method: string): number {
  if (!pricingConfig || typeof pricingConfig !== 'object') return 0
  try {
    const cost = resolveOperationCost(
      pricingConfig as Parameters<typeof resolveOperationCost>[0],
      method,
    )
    return Number.isFinite(cost) && cost >= 0 ? Math.floor(cost) : 0
  } catch {
    return 0
  }
}

export const POST = withCors(async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)
    const rateLimit = await checkRateLimit(apiLimiter, `ap2-settle:${ip}`)
    if (!rateLimit.success) {
      return errorResponse('Too many requests.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    const body = await parseBody(request, settleSchema)
    const { toolSlug, method, paymentContext } = body
    const latencyMs = typeof body.latencyMs === 'number' ? body.latencyMs : 0

    logger.info('ap2.settle_request', { toolSlug, method })

    // Off by default: a key alone does not turn AP2 on (AP2_SETTLEMENT_ENABLED does).
    if (!isAp2Enabled() || !isAp2SettlementEnabled()) {
      return errorResponse(
        'AP2 payments are not configured on this SettleGrid instance.',
        503,
        'AP2_NOT_CONFIGURED',
      )
    }

    const [toolRow] = await db
      .select({
        id: tools.id,
        name: tools.name,
        slug: tools.slug,
        status: tools.status,
        pricingConfig: tools.pricingConfig,
        developerId: tools.developerId,
      })
      .from(tools)
      .where(eq(tools.slug, toolSlug))
      .limit(1)

    const credential =
      typeof paymentContext.payment.proof === 'string'
        ? paymentContext.payment.proof
        : null
    // What makes two requests the same call. AP2 credits no balance: the entry is a record, and
    // takeBps is 0 because our share is taken at payout. accountId is the developer who owns the tool.
    const call = toolRow && {
      rail: 'ap2' as const,
      protocol: 'ap2' as const,
      currency: 'USD',
      takeBps: 0,
      status: 'settled' as const,
      accountId: toolRow.developerId,
      metadata: { toolId: toolRow.id, method, settlementType: 'real-time' },
      description: `ap2 settlement for tool ${toolRow.slug} (${method})`,
      idempotencyKey: body.idempotencyKey,
    }
    const answer = (operationId: string, settledCents: number) => successResponse({
      status: 'settled' as const,
      operationId,
      costCents: settledCents,
      metadata: { protocol: 'ap2' as const, latencyMs, settlementType: 'real-time' as const },
    })

    // A call that was settled, and whose answer got lost, gets that result again. This comes before
    // the price, the tool's status and the credential's expiry: they can have changed since.
    if (call && credential && body.idempotencyKey) {
      const operationId = ap2TransactionId(credential)
      const kept = await findSameSettlement({ ...call, invocationId: operationId })
      if (kept) {
        logger.info('ap2.settle_repeated', { toolSlug, method, costCents: kept.amountCents })
        return answer(operationId, kept.amountCents)
      }
    }

    if (!call || toolRow.status !== 'active') {
      return errorResponse('Tool not found or not active.', 404, 'TOOL_NOT_FOUND')
    }

    const costCents = resolveCostCents(toolRow.pricingConfig, method)
    // The ledger has no entry for 0 cents, so nothing would show that the credential is used.
    if (costCents <= 0) {
      return errorResponse('This method has no price, so it takes no AP2 credential.', 409, 'AP2_NO_PRICE')
    }

    // Verify-first (mirrors /api/x402/settle): a VDC that fails here after
    // passing /verify means it expired or was swapped in the interim.
    const verification = await validateAp2CredentialString(credential, {
      slug: toolRow.slug,
      costCents,
      displayName: toolRow.name,
      merchantId: 'settlegrid_platform',
    })

    if (!verification.valid) {
      logger.info('ap2.settle_rejected', {
        toolSlug,
        method,
        code: verification.error?.code,
      })
      return errorResponse(
        verification.error?.message ?? 'AP2 payment verification failed.',
        402,
        verification.error?.code ?? 'AP2_PAYMENT_FAILED',
      )
    }

    // One credential settles one call. Its entry in the unified ledger is written before the
    // answer: a second use, for this or for another tool, finds it and is refused. If it can't be
    // written, nothing is settled. If the same call is settled by another request at this moment,
    // the answer is what that one settled.
    const operationId = verification.transactionId ?? randomUUID()
    const kept = await recordSettlementOnce({
      ...call,
      invocationId: operationId,
      amountCents: costCents,
      settledAt: new Date().toISOString(), // required for a settled entry
    })
    if (!kept) {
      logger.info('ap2.settle_rejected', { toolSlug, method, code: 'AP2_CREDENTIAL_USED' })
      return errorResponse('This AP2 credential has been used.', 409, 'AP2_CREDENTIAL_USED')
    }

    logger.info('ap2.settle_success', {
      toolSlug,
      method,
      operationId: redactOpId(operationId),
      costCents: kept.amountCents,
    })

    return answer(operationId, kept.amountCents)
  } catch (error) {
    return internalErrorResponse(error)
  }
})
