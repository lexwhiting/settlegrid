import { NextRequest } from 'next/server'
import { z } from 'zod'
import { and, eq, isNull } from 'drizzle-orm'
import { db } from '@/lib/db'
import { auditLogs, developers } from '@/lib/db/schema'
import { requireDeveloper } from '@/lib/middleware/auth'
import {
  parseBody,
  successResponse,
  errorResponse,
  internalErrorResponse,
  ParseBodyError,
} from '@/lib/api'
import { getAppUrl } from '@/lib/env'
import { apiLimiter, checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { writeAuditLog, type AuditAction } from '@/lib/audit'
import { createStripeRailAdapter } from '@settlegrid/mcp'
import type { StripeClient } from '@settlegrid/mcp'
import { getStripeClient } from '@/lib/rails'
import { isConnectAccountGone } from '@/lib/stripe-connect-account'
import { logger } from '@/lib/logger'
import {
  routeDeveloper,
  UnsupportedCountryError,
  InvalidInputError,
} from '@settlegrid/rails'

export const maxDuration = 60

/**
 * P3.RAIL1 — Eligibility-gated Stripe Connect onboarding.
 *
 * Spec-diff fix for D14 + D15 + D17:
 *   - D14: "Eligibility pre-check runs before the onboarding redirect
 *     in every path." Without this gate, a client could skip the
 *     `/onboarding` UI and POST directly here to start a Stripe
 *     account in an unsupported country, dead-ending at Stripe's
 *     own form.
 *   - D15 + hostile (d): "no account-type logic exists outside
 *     router.ts." The Stripe adapter previously defaulted to
 *     `accountType: 'express'` when callers didn't specify. We now
 *     pass the router-decided account type explicitly so the only
 *     account-type source of truth is `routeDeveloper()`.
 *   - D17 + hostile (a): "the eligibility pre-check is not skippable
 *     (client-side bypass test)." This route now runs the same
 *     `routeDeveloper()` call as `/api/eligibility` server-side, so a
 *     client-side bypass attempt that POSTs straight here gets a 403
 *     with a redirect hint to the waitlist.
 *
 * The route accepts country / entity / preferred-currency in the
 * request body. The `/onboarding` Server Component supplies them as
 * hidden form inputs. Callers without a body (legacy or bypass
 * attempts) get a 400 — defaults are NOT silently substituted because
 * a default could mask a real bug (a developer in IN routing through
 * to Express because the default said US).
 */

const connectSchema = z.object({
  countryIso: z
    .string()
    .min(1, 'countryIso is required')
    .max(8, 'countryIso must be at most 8 characters'),
  entityType: z.enum(['individual', 'company']),
  preferredCurrency: z.string().min(1).max(8).default('USD'),
  requestsSelfManaged: z.boolean().optional(),
})

export async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)
    const rateLimit = await checkRateLimit(apiLimiter, `stripe-connect:${ip}`)
    if (!rateLimit.success) {
      return errorResponse(
        'Too many requests. Please try again later.',
        429,
        'RATE_LIMIT_EXCEEDED',
      )
    }

    let auth
    try {
      auth = await requireDeveloper(request)
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Authentication required'
      return errorResponse(message, 401, 'UNAUTHORIZED')
    }

    const userRl = await checkRateLimit(apiLimiter, `stripe-connect:uid:${auth.id}`)
    if (!userRl.success) {
      return errorResponse(
        'Too many requests. Please try again later.',
        429,
        'RATE_LIMIT_EXCEEDED',
      )
    }

    const [developer] = await db
      .select({
        tier: developers.tier,
        stripeConnectId: developers.stripeConnectId,
        stripeConnectStatus: developers.stripeConnectStatus,
      })
      .from(developers)
      .where(eq(developers.id, auth.id))
      .limit(1)

    if (!developer) {
      return errorResponse('Developer not found.', 404, 'NOT_FOUND')
    }

    // ─── P3.RAIL1 eligibility gate ───────────────────────────────
    // Routes the request through the same router used by
    // /api/eligibility so the gate is truly non-skippable. Errors
    // map deterministically to HTTP responses:
    //   - InvalidInputError   → 400 INVALID_INPUT
    //   - UnsupportedCountry  → 403 INELIGIBLE + waitlistUrl hint
    //   - other               → 500 (fail-closed: deny)
    let body
    try {
      body = await parseBody(request, connectSchema)
    } catch (err) {
      if (err instanceof ParseBodyError) {
        return errorResponse(err.message, err.statusCode, 'VALIDATION_ERROR')
      }
      throw err
    }

    const tier = mapTier(developer.tier)
    let accountType: 'express' | 'standard' | 'custom'
    try {
      const decision = routeDeveloper({
        countryIso: body.countryIso,
        entityType: body.entityType,
        preferredCurrency: body.preferredCurrency ?? 'USD',
        tier,
        requestsSelfManaged: body.requestsSelfManaged,
      })
      accountType = decision.accountType
    } catch (err) {
      if (err instanceof InvalidInputError) {
        return errorResponse(
          `Invalid input: ${err.field} is not a valid value.`,
          400,
          'INVALID_INPUT',
        )
      }
      if (err instanceof UnsupportedCountryError) {
        const waitlistUrl =
          `/onboarding/waitlist?country=${encodeURIComponent(err.countryIso)}` +
          `&entity=${encodeURIComponent(err.entityType)}` +
          `&reason=${encodeURIComponent(err.waitlistReason)}`
        return errorResponse(
          'Stripe Connect is not yet available for your country and entity-type combination.',
          403,
          'INELIGIBLE',
          undefined,
          { waitlistUrl, waitlistReason: err.waitlistReason },
        )
      }
      // Unknown router error — fail-closed: deny rather than risk
      // letting a developer through to Stripe in an unknown state.
      throw err
    }

    const stripe = getStripeClient()
    const adapter = createStripeRailAdapter({
      stripe: stripe as unknown as StripeClient,
      appUrl: getAppUrl(),
      // P3.RAIL1 D15 fix: pass the router-decided account type
      // explicitly so the adapter no longer defaults it. router.ts
      // is the single source of truth for the type decision.
      accountType,
    })

    // P2.RAIL1 resumability: two-step flow — persist the externalId
    // BETWEEN account creation and onboarding-link creation. If the
    // link step fails, the next retry reuses the already-persisted ID
    // instead of creating an orphan duplicate account. Matches the
    // pre-refactor persist order exactly.
    //
    // A stored account that Stripe says is gone (deleted, or no longer
    // connected to the platform) can never be onboarded again, so reusing
    // it would fail on every attempt. Start a new account instead. Any
    // other Stripe error is thrown and leaves the stored account alone.
    const storedAccountId = developer.stripeConnectId ?? undefined
    const replacedAccountId =
      storedAccountId && (await isConnectAccountGone(stripe, storedAccountId))
        ? storedAccountId
        : undefined
    const existingAccountId = replacedAccountId ? undefined : storedAccountId
    const { externalId, created } = await adapter.ensureAccount({
      developerId: auth.id,
      email: auth.email,
      existingExternalId: existingAccountId,
      // Stripe fixes an account's country at creation; pass the
      // eligibility-checked onboarding choice so a non-US developer
      // does not get a US account.
      country: body.countryIso.toUpperCase(),
      businessType: body.entityType,
    })

    // The account this developer is onboarded with. Usually the one
    // ensureAccount returned; see the lost-race case below.
    let accountId = externalId

    if (created) {
      // Store the new account only if the record still holds what this
      // request read. Two overlapping requests can each create an account;
      // the first to store wins, and the other must not overwrite it.
      // A replacement and its audit entry are stored together or not at
      // all, so the old-to-new link is never lost: if the entry can't be
      // written, the old account stays on record and a retry starts over.
      const stored = await db.transaction(async (tx) => {
        const updated = await tx
          .update(developers)
          .set({
            stripeConnectId: externalId,
            stripeConnectStatus: 'pending',
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(developers.id, auth.id),
              storedAccountId
                ? eq(developers.stripeConnectId, storedAccountId)
                : isNull(developers.stripeConnectId),
            ),
          )
          .returning({ id: developers.id })

        if (updated.length > 0 && replacedAccountId) {
          await tx.insert(auditLogs).values({
            developerId: auth.id,
            action: 'billing.stripe_connect_account_replaced' satisfies AuditAction,
            resourceType: 'stripe_account',
            resourceId: externalId,
            details: { replacedAccountId, newAccountId: externalId },
            ipAddress: request.headers.get('x-forwarded-for') ?? null,
            userAgent: request.headers.get('user-agent') ?? null,
          })
        }
        return updated
      })

      if (stored.length === 0) {
        // Another request stored its account first. Onboard with that one,
        // so every link we return points at the account on record. The one
        // created here stays empty and is never linked.
        const [current] = await db
          .select({ stripeConnectId: developers.stripeConnectId })
          .from(developers)
          .where(eq(developers.id, auth.id))
          .limit(1)
        if (!current?.stripeConnectId) {
          throw new Error('stripe connect: account changed while onboarding started')
        }
        accountId = current.stripeConnectId
        logger.warn('stripe.connect.duplicate_account_unused', {
          developerId: auth.id,
          unusedAccountId: externalId,
          accountId,
        })
      } else if (replacedAccountId) {
        logger.warn('stripe.connect.account_replaced', {
          developerId: auth.id,
          replacedAccountId,
          newAccountId: externalId,
        })
      }
    }

    const { url } = await adapter.createOnboardingLink(accountId)

    writeAuditLog({
      developerId: auth.id,
      action: 'billing.stripe_connect_started',
      resourceType: 'stripe_account',
      resourceId: accountId,
      details: {
        stripeAccountId: accountId,
        accountType,
        countryIso: body.countryIso.toUpperCase(),
        entityType: body.entityType,
      },
      ipAddress: request.headers.get('x-forwarded-for') ?? undefined,
      userAgent: request.headers.get('user-agent') ?? undefined,
    }).catch(() => {
      /* fire-and-forget */
    })

    return successResponse({ url, accountType })
  } catch (error) {
    return internalErrorResponse(error)
  }
}

/**
 * Map the developer's stored `tier` text column to the closed enum
 * the router accepts. Legacy tier names ('starter', 'growth') are
 * coerced to 'builder' to match the project-wide tier-aliases table.
 *
 * Fail-closed: a missing or unrecognized tier maps to 'free' so a
 * privilege-escalation attempt that smuggles `tier: undefined`
 * cannot accidentally trigger the Standard escalation branch in the
 * router (which requires `tier: 'scale'` exactly).
 */
function mapTier(raw: string | null | undefined): 'free' | 'builder' | 'scale' {
  if (typeof raw !== 'string') return 'free'
  const lower = raw.toLowerCase()
  if (lower === 'scale') return 'scale'
  if (lower === 'builder' || lower === 'starter' || lower === 'growth') {
    return 'builder'
  }
  return 'free'
}
