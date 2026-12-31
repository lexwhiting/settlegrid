import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireDeveloper } from '@/lib/middleware/auth'
import { errorResponse, internalErrorResponse } from '@/lib/api'
import { apiLimiter, checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { writeAuditLog } from '@/lib/audit'
import { isAdminEmail } from '@/lib/admin-emails'
import { isSameOriginRequest } from '@/lib/account-deletion'
import { releaseHeldEarnings } from '@/lib/held-earnings'

export const maxDuration = 60

/** `expectedCents` is the amount on the admin's screen: a changed amount is not released. */
const releaseSchema = z.object({ developerId: z.string().uuid(), expectedCents: z.coerce.number().int().positive() })

/** Form post from /dashboard/admin/held-earnings. Goes back there, where the amounts are up to date. */
export async function POST(request: NextRequest) {
  try {
    const rl = await checkRateLimit(apiLimiter, `held-earnings-release:${getClientIp(request.headers)}`)
    if (!rl.success) return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    if (!isSameOriginRequest(request)) return errorResponse('Forbidden.', 403, 'FORBIDDEN')

    const auth = await requireDeveloper(request).catch(() => null)
    if (!auth) return errorResponse('Authentication required', 401, 'UNAUTHORIZED')
    if (!isAdminEmail(auth.email)) return errorResponse('Forbidden.', 403, 'FORBIDDEN')

    const form = releaseSchema.safeParse(Object.fromEntries(await request.formData()))
    if (!form.success) return errorResponse('Invalid request.', 400, 'VALIDATION_ERROR')
    const { developerId, expectedCents } = form.data
    if (await releaseHeldEarnings(developerId, expectedCents)) {
      await writeAuditLog({
        developerId: auth.id,
        action: 'held_earnings.release',
        resourceType: 'developer',
        resourceId: developerId,
        details: { releasedCents: expectedCents },
      })
    }
    return NextResponse.redirect(new URL('/dashboard/admin/held-earnings', request.url), 303)
  } catch (err) {
    return internalErrorResponse(err)
  }
}
