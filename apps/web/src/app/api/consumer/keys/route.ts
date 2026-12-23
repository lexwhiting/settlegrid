import { NextRequest } from 'next/server'
import { z } from 'zod'
import { desc, eq, and } from 'drizzle-orm'
import { db } from '@/lib/db'
import { apiKeys, tools, consumerToolBalances, consumers } from '@/lib/db/schema'
import { requireConsumer } from '@/lib/middleware/auth'
import { parseBody, successResponse, errorResponse, internalErrorResponse } from '@/lib/api'
import { generateApiKey } from '@/lib/crypto'
import { apiLimiter, checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { writeAuditLog } from '@/lib/audit'
import { apiKeyCreatedEmail } from '@/lib/email'
import { sendNotificationEmail } from '@/lib/notifications'
import { finishAfterReply } from '@/lib/after-reply'

export const maxDuration = 60


const createKeySchema = z.object({
  toolId: z.string().uuid('Invalid tool ID'),
})

export async function GET(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)
    const rateLimit = await checkRateLimit(apiLimiter, `keys-list:${ip}`)
    if (!rateLimit.success) {
      return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    let auth
    try {
      auth = await requireConsumer(request)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Authentication required'
      return errorResponse(message, 401, 'UNAUTHORIZED')
    }

    const userRl = await checkRateLimit(apiLimiter, `keys-list:uid:${auth.id}`)
    if (!userRl.success) {
      return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    const keys = await db
      .select({
        id: apiKeys.id,
        keyPrefix: apiKeys.keyPrefix,
        toolId: apiKeys.toolId,
        status: apiKeys.status,
        isTestKey: apiKeys.isTestKey,
        ipAllowlist: apiKeys.ipAllowlist,
        lastUsedAt: apiKeys.lastUsedAt,
        createdAt: apiKeys.createdAt,
      })
      .from(apiKeys)
      .where(eq(apiKeys.consumerId, auth.id))
      .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id)) // newest first, so the cap never hides a new key
      .limit(500)

    return successResponse({ keys })
  } catch (error) {
    return internalErrorResponse(error)
  }
}

export async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)
    const rateLimit = await checkRateLimit(apiLimiter, `keys-create:${ip}`)
    if (!rateLimit.success) {
      return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    let auth
    try {
      auth = await requireConsumer(request)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Authentication required'
      return errorResponse(message, 401, 'UNAUTHORIZED')
    }

    const userRl = await checkRateLimit(apiLimiter, `keys-create:uid:${auth.id}`)
    if (!userRl.success) {
      return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    const body = await parseBody(request, createKeySchema)

    // Verify tool exists and is active
    const [tool] = await db
      .select({ id: tools.id, name: tools.name, status: tools.status, developerId: tools.developerId })
      .from(tools)
      .where(eq(tools.id, body.toolId))
      .limit(1)

    if (!tool) {
      return errorResponse('Tool not found.', 404, 'NOT_FOUND')
    }

    if (tool.status !== 'active') {
      return errorResponse('Tool is not active.', 400, 'TOOL_NOT_ACTIVE')
    }

    // Check if consumer already has an active key for this tool
    const [existingKey] = await db
      .select({ id: apiKeys.id })
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.consumerId, auth.id),
          eq(apiKeys.toolId, body.toolId),
          eq(apiKeys.status, 'active')
        )
      )
      .limit(1)

    if (existingKey) {
      return errorResponse(
        'You already have an active API key for this tool. Revoke it first to create a new one.',
        409,
        'KEY_EXISTS'
      )
    }

    // Require a usable balance before issuing a key: a positive per-tool
    // balance for this tool, or a positive global (credit pack) balance.
    // These are the same two balances the proxy charges against.
    const [toolBalance] = await db
      .select({ balanceCents: consumerToolBalances.balanceCents })
      .from(consumerToolBalances)
      .where(
        and(
          eq(consumerToolBalances.consumerId, auth.id),
          eq(consumerToolBalances.toolId, body.toolId)
        )
      )
      .limit(1)

    if (!toolBalance || toolBalance.balanceCents <= 0) {
      const [consumer] = await db
        .select({ globalBalanceCents: consumers.globalBalanceCents })
        .from(consumers)
        .where(eq(consumers.id, auth.id))
        .limit(1)

      if ((consumer?.globalBalanceCents ?? 0) <= 0) {
        return errorResponse(
          'You need credit before creating an API key. Buy credits for this tool or a credit pack, then try again.',
          402,
          'INSUFFICIENT_BALANCE'
        )
      }
    }

    const { key, hash, prefix } = generateApiKey()

    const [created] = await db
      .insert(apiKeys)
      .values({
        consumerId: auth.id,
        toolId: body.toolId,
        keyHash: hash,
        keyPrefix: prefix,
      })
      .returning({
        id: apiKeys.id,
        keyPrefix: apiKeys.keyPrefix,
        toolId: apiKeys.toolId,
        status: apiKeys.status,
        createdAt: apiKeys.createdAt,
      })

    // Audit log: API key created
    writeAuditLog({
      consumerId: auth.id,
      action: 'api_key.created',
      resourceType: 'apiKey',
      resourceId: created.id,
      details: { toolId: body.toolId, keyPrefix: prefix },
      ipAddress: ip,
    }).catch(() => {})

    // API key creation notification email, finished after the reply. This is an
    // account-security email to the consumer, so it is sent as critical and
    // is not gated on the tool developer's notification preferences.
    try {
      const toolName = tool.name ?? 'Unknown Tool'
      const template = apiKeyCreatedEmail(auth.email, prefix, toolName)
      finishAfterReply(
        'consumer API key created email',
        sendNotificationEmail({
          developerId: tool.developerId,
          eventKey: 'api_key_created',
          email: auth.email,
          subject: template.subject,
          html: template.html,
          critical: true,
        }),
      )
    } catch {
      // Never let email generation crash the response
    }

    return successResponse(
      {
        key, // Full key returned ONCE — never stored in plaintext
        apiKey: {
          id: created.id,
          keyPrefix: created.keyPrefix,
          toolId: created.toolId,
          status: created.status,
          createdAt: created.createdAt,
        },
      },
      201
    )
  } catch (error) {
    return internalErrorResponse(error)
  }
}
