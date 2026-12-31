import { NextRequest } from 'next/server'
import Stripe from 'stripe'
import { eq } from 'drizzle-orm'
import { db } from '@/lib/db'
import { consumers } from '@/lib/db/schema'
import { requireConsumer } from '@/lib/middleware/auth'
import { successResponse, errorResponse, internalErrorResponse, parseBody, ParseBodyError } from '@/lib/api'
import { apiLimiter, checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { logger } from '@/lib/logger'
import { getStripeSecretKey, getAppUrl } from '@/lib/env'
import { z } from 'zod'

export const maxDuration = 60

// ─── Credit Pack Definitions ─────────────────────────────────────────────────

interface CreditPack {
  id: string
  label: string
  creditAmountCents: number
  priceCents: number
  discountPct: number
}

/** Packs cost what they are worth. The Stripe webhook checks the paid amount against its own copy. */
const CREDIT_PACKS: CreditPack[] = [
  {
    id: 'pack_20',
    label: '$20 Starter Pack',
    creditAmountCents: 2000,
    priceCents: 2000,
    discountPct: 0,
  },
  {
    id: 'pack_100',
    label: '$100 Credit Pack',
    creditAmountCents: 10000,
    priceCents: 10000,
    discountPct: 0,
  },
  {
    id: 'pack_500',
    label: '$500 Credit Pack',
    creditAmountCents: 50000,
    priceCents: 50000,
    discountPct: 0,
  },
  {
    id: 'pack_1000',
    label: '$1000 Credit Pack',
    creditAmountCents: 100000,
    priceCents: 100000,
    discountPct: 0,
  },
]

/** Stripe line item description; the discount is named only when there is one. */
function packDescription(pack: CreditPack): string {
  const credits = `$${(pack.creditAmountCents / 100).toFixed(2)} in SettleGrid credits`
  return pack.discountPct > 0 ? `${credits} (${pack.discountPct}% discount)` : credits
}

function getStripe(): Stripe {
  return new Stripe(getStripeSecretKey())
}

const VALID_PACK_IDS = ['pack_20', 'pack_100', 'pack_500', 'pack_1000'] as const

const purchaseSchema = z.object({
  packId: z.enum(VALID_PACK_IDS),
})

// ─── Route Handlers ──────────────────────────────────────────────────────────

/**
 * GET /api/consumer/credit-packs — returns available credit packs with pricing.
 */
export async function GET(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)
    const rl = await checkRateLimit(apiLimiter, `consumer-credit-packs:${ip}`)
    if (!rl.success) return errorResponse('Too many requests.', 429, 'RATE_LIMIT_EXCEEDED')

    return successResponse({
      packs: CREDIT_PACKS.map((pack) => ({
        id: pack.id,
        label: pack.label,
        creditAmountCents: pack.creditAmountCents,
        creditAmountDisplay: `$${(pack.creditAmountCents / 100).toFixed(2)}`,
        priceCents: pack.priceCents,
        priceDisplay: `$${(pack.priceCents / 100).toFixed(2)}`,
        discountPct: pack.discountPct,
        savingsCents: pack.creditAmountCents - pack.priceCents,
        savingsDisplay: `$${((pack.creditAmountCents - pack.priceCents) / 100).toFixed(2)}`,
      })),
    })
  } catch (error) {
    return internalErrorResponse(error)
  }
}

/**
 * POST /api/consumer/credit-packs — creates a Stripe checkout session for a credit pack.
 * Returns the checkout URL for redirect.
 */
export async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)
    const rl = await checkRateLimit(apiLimiter, `consumer-credit-packs-buy:${ip}`)
    if (!rl.success) return errorResponse('Too many requests.', 429, 'RATE_LIMIT_EXCEEDED')

    let auth
    try {
      auth = await requireConsumer(request)
    } catch (err) {
      return errorResponse(err instanceof Error ? err.message : 'Authentication required', 401, 'UNAUTHORIZED')
    }

    const userRl = await checkRateLimit(apiLimiter, `consumer-credit-packs-buy:uid:${auth.id}`)
    if (!userRl.success) return errorResponse('Too many requests.', 429, 'RATE_LIMIT_EXCEEDED')

    let parsed: z.infer<typeof purchaseSchema>
    try {
      parsed = await parseBody(request, purchaseSchema)
    } catch (err) {
      if (err instanceof ParseBodyError) {
        return errorResponse(err.message, err.statusCode, 'VALIDATION_ERROR')
      }
      return errorResponse('Invalid request body.', 400, 'VALIDATION_ERROR')
    }

    const { packId } = parsed
    const pack = CREDIT_PACKS.find((p) => p.id === packId)
    if (!pack) {
      return errorResponse('Invalid pack ID.', 400, 'INVALID_PACK')
    }

    // Get consumer's Stripe customer ID or create one
    const [consumer] = await db
      .select({
        stripeCustomerId: consumers.stripeCustomerId,
        email: consumers.email,
      })
      .from(consumers)
      .where(eq(consumers.id, auth.id))
      .limit(1)

    if (!consumer) {
      return errorResponse('Consumer not found.', 404, 'NOT_FOUND')
    }

    const stripe = getStripe()
    const appUrl = getAppUrl()

    let customerId = consumer.stripeCustomerId

    if (!customerId) {
      const customer = await stripe.customers.create({
        email: consumer.email,
        metadata: { consumerId: auth.id, source: 'credit-pack' },
      })
      customerId = customer.id

      await db
        .update(consumers)
        .set({ stripeCustomerId: customerId })
        .where(eq(consumers.id, auth.id))
    }

    // Create Stripe Checkout Session
    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'payment',
      // Paid at once, like the other credit checkout.
      payment_method_types: ['card'],
      line_items: [
        {
          price_data: {
            currency: 'usd',
            unit_amount: pack.priceCents,
            product_data: {
              name: pack.label,
              description: packDescription(pack),
            },
          },
          quantity: 1,
        },
      ],
      metadata: {
        type: 'credit_pack',
        consumerId: auth.id,
        packId: pack.id,
        creditAmountCents: String(pack.creditAmountCents),
      },
      success_url: `${appUrl}/consumer?purchase=success&pack=${pack.id}`,
      cancel_url: `${appUrl}/consumer?purchase=cancelled`,
    })

    logger.info('consumer.credit_pack.checkout_created', {
      consumerId: auth.id,
      packId: pack.id,
      sessionId: session.id,
    })

    return successResponse({
      checkoutUrl: session.url,
      sessionId: session.id,
    })
  } catch (error) {
    return internalErrorResponse(error)
  }
}
