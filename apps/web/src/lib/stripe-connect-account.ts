import type Stripe from 'stripe'

/**
 * Stripe error codes that mean the platform can no longer use a connected
 * account: it was deleted, or its connection to the platform was removed.
 */
const ACCOUNT_GONE_CODES = new Set(['account_invalid', 'resource_missing'])

/**
 * Ask Stripe whether a stored connected account is gone for good.
 *
 * Returns true ONLY on a definite answer from Stripe. Every other failure
 * (network, rate limit, bad API key, Stripe outage) is rethrown, so a
 * temporary problem never looks like a missing account and never causes a
 * working account to be replaced.
 *
 * A rejected or restricted account still exists, so this returns false for
 * it: re-onboarding must not be a way around a rejection.
 */
export async function isConnectAccountGone(
  stripe: Pick<Stripe, 'accounts'>,
  accountId: string,
): Promise<boolean> {
  try {
    const account = (await stripe.accounts.retrieve(accountId)) as { deleted?: boolean }
    return account.deleted === true
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    if (typeof code === 'string' && ACCOUNT_GONE_CODES.has(code)) return true
    throw err
  }
}

/**
 * Whether Stripe lets a connected account be paid right now. Same rule as the
 * onboarding callback: both charges and payouts must be on. An account that is
 * gone can't be paid; any failure to get an answer is thrown.
 */
export async function canConnectAccountBePaid(
  stripe: Pick<Stripe, 'accounts'>,
  accountId: string,
): Promise<boolean> {
  try {
    const account = await stripe.accounts.retrieve(accountId, undefined, {
      timeout: 10_000,
      maxNetworkRetries: 1,
    })
    return account.charges_enabled === true && account.payouts_enabled === true
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code
    if (typeof code === 'string' && ACCOUNT_GONE_CODES.has(code)) return false
    throw err
  }
}
