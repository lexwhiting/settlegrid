import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createServerClient } from '@supabase/ssr'
import { requireDeveloper } from '@/lib/middleware/auth'
import { successResponse, errorResponse, internalErrorResponse, parseBody } from '@/lib/api'
import { apiLimiter, checkRateLimit, getClientIp } from '@/lib/rate-limit'
import { writeAuditLog } from '@/lib/audit'
import { FACTOR_NAME, isEarlierSetUp } from '@/lib/auth/second-step'

export const maxDuration = 30

// ── GET /api/auth/mfa — check MFA status ─────────────────────────────────────

export async function GET(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)
    const rl = await checkRateLimit(apiLimiter, `mfa-status:${ip}`)
    if (!rl.success) {
      return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    let auth
    try {
      auth = await requireDeveloper(request)
    } catch (err) {
      return errorResponse(err instanceof Error ? err.message : 'Authentication required', 401, 'UNAUTHORIZED')
    }

    const userRl = await checkRateLimit(apiLimiter, `mfa-status:uid:${auth.id}`)
    if (!userRl.success) {
      return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    const supabase = createSupabaseFromRequest(request)
    const { data, error } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()

    if (error) {
      return errorResponse('Failed to retrieve MFA status.', 500, 'MFA_STATUS_ERROR')
    }

    // List enrolled factors to get factor details
    const { data: factorsData } = await supabase.auth.mfa.listFactors()
    const totpFactors = factorsData?.totp ?? []

    return successResponse({
      enrolled: totpFactors.length > 0,
      currentLevel: data.currentLevel,
      nextLevel: data.nextLevel,
      factors: totpFactors.map((f) => ({
        id: f.id,
        friendlyName: f.friendly_name,
        status: f.status,
        createdAt: f.created_at,
      })),
      developerId: auth.id,
    })
  } catch (error) {
    return internalErrorResponse(error)
  }
}

// ── POST /api/auth/mfa — enroll TOTP factor ──────────────────────────────────

export async function POST(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)
    const rl = await checkRateLimit(apiLimiter, `mfa-enroll:${ip}`)
    if (!rl.success) {
      return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    let auth
    try {
      auth = await requireDeveloper(request)
    } catch (err) {
      return errorResponse(err instanceof Error ? err.message : 'Authentication required', 401, 'UNAUTHORIZED')
    }

    const userRl = await checkRateLimit(apiLimiter, `mfa-enroll:uid:${auth.id}`)
    if (!userRl.success) {
      return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    const supabase = createSupabaseFromRequest(request)
    const { data, error } = await supabase.auth.mfa.enroll({
      factorType: 'totp',
      friendlyName: FACTOR_NAME,
    })

    if (error) {
      return errorResponse(error.message || 'Failed to start MFA enrollment.', 400, 'MFA_ENROLL_ERROR')
    }

    return successResponse({
      factorId: data.id,
      // An SVG image as a data: URL, drawn by Supabase. Not named qrCode: an earlier settings page that is still
      // open does something else with that name.
      qrPicture: data.totp.qr_code,
      secret: data.totp.secret,
    })
  } catch (error) {
    return internalErrorResponse(error)
  }
}

// ── PUT /api/auth/mfa — verify and activate factor ───────────────────────────

const verifySchema = z.object({
  factorId: z.string().min(1),
  code: z.string().length(6).regex(/^\d{6}$/, 'Code must be a 6-digit number'),
})

export async function PUT(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)
    // G4-3 (LBD-2): fail-CLOSED so a rate-limit-store REJECTION can't evaporate
    // brute-force protection on this TOTP-code verify surface. This closes the
    // store-REJECTION path only (conn-refused / DNS / auth / 5xx); a HANGING store
    // still fails-OPEN via Upstash's built-in 5s timeout race (resolves
    // success:true inside limiter.limit() before checkRateLimit's catch). That
    // hang residual is backstopped by GoTrue's own server-side MFA-verify throttle.
    const rl = await checkRateLimit(apiLimiter, `mfa-verify:${ip}`, { failMode: 'closed' })
    if (!rl.success) {
      return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    let auth
    try {
      auth = await requireDeveloper(request)
    } catch (err) {
      return errorResponse(err instanceof Error ? err.message : 'Authentication required', 401, 'UNAUTHORIZED')
    }

    // G4-3 (LBD-2): fail-CLOSED, same rationale as the ip bucket above.
    const userRl = await checkRateLimit(apiLimiter, `mfa-verify:uid:${auth.id}`, { failMode: 'closed' })
    if (!userRl.success) {
      return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    const body = await parseBody(request, verifySchema)
    // Giving the code replaces the session. The browser needs the new one, or it
    // would be asked for a code again right after switching two-factor on.
    const sessionCookies = NextResponse.next().cookies
    const supabase = createSupabaseFromRequest(request, sessionCookies)

    // An earlier settings page that is still open may ask to switch on its own set-up.
    const { data: { user } } = await supabase.auth.getUser()
    const factor = user?.factors?.find((f) => f.id === body.factorId)
    if (!factor || isEarlierSetUp(factor)) {
      return errorResponse('Please reload this page and start the two-factor set-up again.', 409, 'MFA_SETUP_EXPIRED')
    }

    // Create a challenge for the factor
    const { data: challengeData, error: challengeError } = await supabase.auth.mfa.challenge({
      factorId: body.factorId,
    })

    if (challengeError) {
      return errorResponse(challengeError.message || 'Failed to create MFA challenge.', 400, 'MFA_CHALLENGE_ERROR')
    }

    // Verify the TOTP code against the challenge
    const { data: verifyData, error: verifyError } = await supabase.auth.mfa.verify({
      factorId: body.factorId,
      challengeId: challengeData.id,
      code: body.code,
    })

    if (verifyError) {
      return errorResponse(verifyError.message || 'Invalid verification code.', 400, 'MFA_VERIFY_ERROR')
    }

    writeAuditLog({
      developerId: auth.id,
      action: 'security.mfa_enabled',
      resourceType: 'mfa_factor',
      resourceId: body.factorId,
      details: { factorId: body.factorId },
      ipAddress: request.headers.get('x-forwarded-for') ?? undefined,
      userAgent: request.headers.get('user-agent') ?? undefined,
    }).catch(() => {/* fire-and-forget */})

    const response = successResponse({
      verified: true,
      factorId: body.factorId,
      session: (verifyData as Record<string, unknown>).session ?? null,
    })
    sessionCookies.getAll().forEach((cookie) => response.cookies.set(cookie))
    return response
  } catch (error) {
    return internalErrorResponse(error)
  }
}

// ── DELETE /api/auth/mfa — unenroll factor ───────────────────────────────────

const unenrollSchema = z.object({
  factorId: z.string().min(1),
})

export async function DELETE(request: NextRequest) {
  try {
    const ip = getClientIp(request.headers)
    const rl = await checkRateLimit(apiLimiter, `mfa-unenroll:${ip}`)
    if (!rl.success) {
      return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    let auth
    try {
      auth = await requireDeveloper(request)
    } catch (err) {
      return errorResponse(err instanceof Error ? err.message : 'Authentication required', 401, 'UNAUTHORIZED')
    }

    const userRl = await checkRateLimit(apiLimiter, `mfa-unenroll:uid:${auth.id}`)
    if (!userRl.success) {
      return errorResponse('Too many requests. Please try again later.', 429, 'RATE_LIMIT_EXCEEDED')
    }

    // DELETE body parsing — read from URL search params as fallback
    let factorId: string
    try {
      const body = await parseBody(request, unenrollSchema)
      factorId = body.factorId
    } catch {
      // Fallback: try query param
      const url = new URL(request.url)
      factorId = url.searchParams.get('factorId') ?? ''
      if (!factorId) {
        return errorResponse('factorId is required.', 422, 'VALIDATION_ERROR')
      }
    }

    const sessionCookies = NextResponse.next().cookies
    const supabase = createSupabaseFromRequest(request, sessionCookies)
    const { data: { user } } = await supabase.auth.getUser()
    if (!user?.factors?.some((f) => f.id === factorId)) {
      return errorResponse('This two-factor set-up no longer exists. Please reload this page.', 404, 'MFA_NOT_FOUND')
    }

    // A code given for this set-up no longer counts, also not next to another one. Supabase takes it out of renewed tokens, but a token
    // that is already out keeps it. So the other sessions end before the set-up is removed, and every session after it: this one, and
    // any that gave a code for it in between.
    const { data: { session } } = await supabase.auth.getSession()
    // Not `auth.signOut()`, which doesn't report every refusal.
    const endSessions = async (scope: 'others' | 'global') => !!session && !(await supabase.auth.admin.signOut(session.access_token, scope)).error
    if (!(await endSessions('others'))) {
      return errorResponse('We couldn’t sign you out everywhere, so nothing was changed. Please try again.', 502, 'MFA_SIGN_OUT_ERROR')
    }
    let isRemoved = !(await supabase.auth.mfa.unenroll({ factorId })).error
    if (!isRemoved) {
      // It may be gone all the same, if only the answer was lost.
      const { data: now } = await supabase.auth.getUser()
      isRemoved = !!now.user && !now.user.factors?.some((f) => f.id === factorId)
    }
    const isSignedOut = (await endSessions('global')) || (await endSessions('global'))
    await supabase.auth.signOut({ scope: 'local' }) // clears the cookies
    const withCookies = (response: NextResponse) => {
      sessionCookies.getAll().forEach((cookie) => response.cookies.set(cookie))
      return response
    }
    if (!isRemoved) {
      return withCookies(errorResponse('We couldn’t confirm that two-factor was removed. Please sign in again and check it here.', 502, 'MFA_UNENROLL_ERROR'))
    }

    writeAuditLog({
      developerId: auth.id,
      action: 'security.mfa_disabled',
      resourceType: 'mfa_factor',
      resourceId: factorId,
      details: { factorId },
      ipAddress: request.headers.get('x-forwarded-for') ?? undefined,
      userAgent: request.headers.get('user-agent') ?? undefined,
    }).catch(() => {/* fire-and-forget */})

    if (!isSignedOut) {
      return withCookies(errorResponse('Two-factor was removed, but we couldn’t sign you out everywhere. Please sign out and sign in again.', 502, 'MFA_SIGN_OUT_ERROR'))
    }
    return withCookies(successResponse({ unenrolled: true, factorId }))
  } catch (error) {
    return internalErrorResponse(error)
  }
}

// ── Supabase client helper ───────────────────────────────────────────────────

function createSupabaseFromRequest(
  request: NextRequest,
  cookiesOut: NextResponse['cookies'] = NextResponse.next().cookies,
) {
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet: Array<{ name: string; value: string; options?: Record<string, unknown> }>) {
          cookiesToSet.forEach(({ name, value, options }) => {
            try { cookiesOut.set(name, value, options) } catch { /* ignore */ }
          })
        },
      },
    }
  )
}
