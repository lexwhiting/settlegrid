/**
 * Admin allow-list, read from server-side configuration instead of source.
 *
 * `ADMIN_EMAILS` is a comma- or whitespace-separated list of addresses.
 * Matching is case-insensitive and ignores surrounding whitespace.
 *
 * Fails closed: unset, empty or whitespace-only means NO admin. Admin routes
 * then return 403 and admin pages redirect, for everyone. Never add a default.
 */
export function getAdminEmails(): string[] {
  const raw = process.env.ADMIN_EMAILS ?? ''
  const seen = new Set<string>()
  for (const part of raw.split(/[\s,]+/)) {
    const e = part.trim().toLowerCase()
    if (e && e.includes('@')) seen.add(e)
  }
  return [...seen]
}

/** True only if `email` is on the configured admin allow-list. */
export function isAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false
  const e = email.trim().toLowerCase()
  if (!e) return false
  return getAdminEmails().includes(e)
}
