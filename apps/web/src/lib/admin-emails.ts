/**
 * Admin allow-list, read from server-side configuration instead of source.
 *
 * `ADMIN_EMAILS` is a comma- or whitespace-separated list of addresses.
 *
 * Matching is EXACT, as it was with the per-route literal lists: the
 * authenticated identity is compared as-is, with no case folding or
 * trimming, so a variant spelling of an address never matches. Only the
 * configured list is split on its separators.
 *
 * Fails closed: unset, empty or whitespace-only means NO admin. Every admin
 * surface then denies everyone with its existing response (the admin API
 * routes keep their own 403 or 404, the admin pages call `forbidden()`).
 * Never add a default.
 */
export function getAdminEmails(): string[] {
  const raw = process.env.ADMIN_EMAILS ?? ''
  const seen = new Set<string>()
  for (const part of raw.split(/[\s,]+/)) {
    if (part && part.includes('@')) seen.add(part)
  }
  return [...seen]
}

/** True only if `email` exactly equals an address on the configured allow-list. */
export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false
  return getAdminEmails().includes(email)
}

/**
 * The single recipient for operational alert emails (cron monitors, the weekly
 * report, the gas-wallet alert): `ADMIN_EMAIL` if set, else the first entry of
 * `ADMIN_EMAILS`. Returns null when neither is configured; callers then skip
 * the send and log, instead of falling back to an address in source.
 */
export function getAdminAlertEmail(): string | null {
  const single = process.env.ADMIN_EMAIL?.trim()
  if (single) return single
  return getAdminEmails()[0] ?? null
}
