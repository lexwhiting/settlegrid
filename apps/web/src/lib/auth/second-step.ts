/**
 * The second sign-in step: an account with a verified two-factor factor has to
 * give its code before a session counts as signed in. Used by the middleware
 * (edge), the server auth helpers and the login pages, so it stays free of
 * Node-only imports.
 */
import type { SupabaseClient, User } from '@supabase/supabase-js'

/** Sign-in page that asks for the code. */
export const SECOND_STEP_PATH = '/login/verify'

/** `redirect` must already be a safe same-origin path; the page checks it again. */
export function secondStepUrl(redirect: string): string {
  return `${SECOND_STEP_PATH}?redirect=${encodeURIComponent(redirect)}`
}

/**
 * Set-ups made with the earlier settings page have this name. That page got its QR picture in another way, so they are replaced and
 * not carried over. They count as no set-up at all: sign-in never asked for them, and the settings page offers to set up again,
 * which removes them.
 */
const EARLIER_NAME = 'SettleGrid'
export const FACTOR_NAME = 'SettleGrid authenticator'
export const isEarlierSetUp = (factor: { friendly_name?: string } | null | undefined) => factor?.friendly_name === EARLIER_NAME

interface SessionReader {
  auth: { getSession(): Promise<{ data: { session: { access_token: string } | null } }> }
}

function tokenClaims(token: string): { sub?: unknown; aal?: unknown; amr?: unknown } {
  const payload = token.split('.')[1] ?? ''
  return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))
}

/**
 * True when the account has a verified factor and this session hasn't given the
 * code (assurance level below aal2).
 *
 * Pass the user that `getUser()` returned on the same client. Supabase Auth
 * answered that call, so the factor list is current and the access token is
 * genuine; no further request is needed to read the level from it. The copy of
 * the user inside the session cookie is not used. The token can be renewed
 * between the two calls, so it also has to belong to the same user. A level that
 * can't be read counts as "code not given".
 *
 * Supabase leaves `factors` out for an account without any.
 */
export async function needsSecondStep(
  supabase: SessionReader,
  user: { id: string; factors?: unknown },
): Promise<boolean> {
  const { factors } = user
  if (factors === undefined || factors === null) return false
  if (Array.isArray(factors) && !factors.some((f) => f?.status === 'verified' && !isEarlierSetUp(f))) return false

  try {
    const { data } = await supabase.auth.getSession()
    const claims = tokenClaims(data.session?.access_token ?? '')
    return claims.aal !== 'aal2' || claims.sub !== user.id
  } catch {
    return true
  }
}

/** The authenticator apps this account can give a code from. */
export function verifiedTotpIds(user: Pick<User, 'factors'>): string[] {
  return (user.factors ?? [])
    .filter((f) => f.status === 'verified' && f.factor_type === 'totp' && !isEarlierSetUp(f))
    .map((f) => f.id)
}

export type SecondStepResult = { ok: true; usedPassword: boolean } | { ok: false; message: string }

/**
 * Browser only: gives the code to Supabase, which replaces the session with one
 * at aal2. A code doesn't say which authenticator it came from, so each is tried.
 */
export async function giveSecondStepCode(
  supabase: SupabaseClient,
  factorIds: string[],
  code: string,
): Promise<SecondStepResult> {
  let message = 'We couldn’t check your code. Please try again.'
  let isLimited = false
  for (const factorId of factorIds) {
    try {
      const { data, error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code })
      if (!error) {
        const { amr } = tokenClaims(data.access_token)
        return {
          ok: true,
          usedPassword: Array.isArray(amr) && amr.some((m) => m?.method === 'password'),
        }
      }
      // The code may belong to that authenticator, so a wrong code for another one doesn't change this message.
      if (error.status === 429) isLimited = true
      else if (error.code === 'mfa_verification_failed') message = 'That code is wrong or has expired. Please try again.'
    } catch {
      // Try the next authenticator; the message above covers it.
    }
  }
  return { ok: false, message: isLimited ? 'Too many attempts. Please wait a few minutes and try again.' : message }
}
