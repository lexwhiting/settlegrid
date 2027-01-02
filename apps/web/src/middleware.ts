import { createServerClient } from '@supabase/ssr'
import { NextRequest, NextResponse } from 'next/server'
import { getGateSecret, getGatePassword } from '@/lib/env'
import { needsSecondStep, secondStepUrl } from '@/lib/auth/second-step'
import { safeRelativePath } from '@/lib/safe-redirect'

/**
 * Constant-time string comparison for Edge runtime (no Node crypto.timingSafeEqual).
 */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let mismatch = 0
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return mismatch === 0
}

async function computeExpectedToken(secret: string): Promise<string> {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode('settlegrid-access-granted')
  )
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

async function verifyGateAccess(request: NextRequest): Promise<boolean> {
  let secret: string
  try {
    secret = getGateSecret()
  } catch {
    return true // No secret configured = open access
  }

  const token = request.cookies.get('settlegrid_access')?.value
  if (!token || token.length !== 64) return false

  const expectedToken = await computeExpectedToken(secret)
  return timingSafeEqual(token, expectedToken)
}

/** Paths that bypass the password gate entirely */
const gatePublicPatterns = [
  '/api/',
  '/_next/',
  '/favicon',
  '/gate',
  '/login',
  '/register',
  '/auth/',
  '/tools',
  '/docs',
  '/status',
  '/unsubscribe',
]

function isGatePublicPath(pathname: string): boolean {
  return gatePublicPatterns.some((pattern) => pathname.startsWith(pattern))
}

function addSecurityHeaders(response: NextResponse): void {
  response.headers.set('X-Frame-Options', 'DENY')
  response.headers.set('X-Content-Type-Options', 'nosniff')
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')

  // In production, omit 'unsafe-eval' from script-src. Next.js needs it in dev for
  // fast-refresh / eval-based source maps, but it is unnecessary in production builds.
  //
  // PostHog's client SDK lazy-loads helper bundles (web-vitals, recorder,
  // dead-clicks, surveys, the array config) from us-assets.i.posthog.com and
  // us.i.posthog.com. Without these in script-src the SDK's main script
  // loads via 'unsafe-inline' but every lazy-loaded helper is blocked,
  // silently breaking client-side funnel telemetry (gallery_viewed,
  // template_detail_viewed, etc.). The wildcard *.posthog.com covers EU
  // variants if NEXT_PUBLIC_POSTHOG_HOST is ever switched.
  const scriptSrc = process.env.NODE_ENV === 'production'
    ? "script-src 'self' 'unsafe-inline' https://*.posthog.com"
    : "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://*.posthog.com"

  response.headers.set(
    'Content-Security-Policy',
    `default-src 'self'; ${scriptSrc}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' https: https://ncqjvmpruutwhilldcjp.supabase.co https://auth.settlegrid.ai; frame-src https://ncqjvmpruutwhilldcjp.supabase.co https://auth.settlegrid.ai; frame-ancestors 'none'; worker-src 'self' blob:`
  )
  response.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
}

export default async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl

  // Gate check for non-public paths
  if (!isGatePublicPath(pathname)) {
    let gatePassword: string | undefined
    try {
      gatePassword = getGatePassword()
    } catch {
      gatePassword = undefined
    }
    if (gatePassword && !(await verifyGateAccess(request))) {
      return NextResponse.redirect(new URL('/gate', request.url))
    }
  }

  // Refresh Supabase session via middleware helper
  let supabaseResponse = NextResponse.next({ request })
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value))
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  let user: Awaited<ReturnType<typeof supabase.auth.getUser>>['data']['user'] = null
  try {
    const { data } = await supabase.auth.getUser()
    user = data.user
  } catch {
    // Supabase unreachable — treat as unauthenticated and continue
  }

  // Protect dashboard routes: redirect unauthenticated users to /login
  // Only dashboard, consumer, and Stripe Connect onboarding routes require
  // auth — everything else is public (API routes handle their own auth and
  // return 401).
  //
  // /onboarding is protected because its "Continue with Stripe" button POSTs
  // to /api/stripe/connect, which requires a developer session. Without this
  // guard a logged-out visitor fills in the form and then hits a bare
  // "Authentication required" error with no way to sign in. Redirecting up
  // front (with ?redirect= back here) is the only path that lets them finish.
  const isProtectedRoute =
    pathname.startsWith('/dashboard') ||
    pathname.startsWith('/consumer') ||
    pathname.startsWith('/onboarding')
  if (isProtectedRoute && !user) {
    const loginUrl = new URL('/login', request.url)
    loginUrl.searchParams.set('redirect', pathname)
    return NextResponse.redirect(loginUrl)
  }

  const isSignInPage = pathname === '/login' || pathname === '/register'

  // An account with two-factor authentication gives its code before it reaches
  // these pages. The API routes check the same thing in requireDeveloper and
  // requireConsumer. Public pages stay open.
  if (
    user &&
    (isProtectedRoute || isSignInPage || pathname.startsWith('/admin')) &&
    (await needsSecondStep(supabase, user))
  ) {
    const target = isSignInPage
      ? safeRelativePath(request.nextUrl.searchParams.get('redirect'))
      : pathname + request.nextUrl.search
    const redirect = NextResponse.redirect(new URL(secondStepUrl(target), request.url))
    // Keep a session that was renewed during this request.
    supabaseResponse.cookies.getAll().forEach((cookie) => redirect.cookies.set(cookie))
    return redirect
  }

  // If user is logged in and visits /login or /register, redirect to /dashboard
  if (user && isSignInPage) {
    return NextResponse.redirect(new URL('/dashboard', request.url))
  }

  addSecurityHeaders(supabaseResponse)
  return supabaseResponse
}

export const config = {
  matcher: ['/((?!_next|_vercel|.*\\..*).*)'],
}
