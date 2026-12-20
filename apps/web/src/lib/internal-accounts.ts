/**
 * Internal / seed / system SettleGrid accounts that must be EXCLUDED from
 * growth/traction metrics: the founder's accounts, internal ops addresses, the
 * seed-data account (apps/web/scripts/seed-dashboard-data.ts), and the system
 * account that owns the crawled catalog (system@settlegrid.com).
 *
 * Established 2026-06-14 after a prod audit found ~90% of "traction" metrics were
 * seed/internal (29/31 active tools + ~7/16 developers). See
 * docs/tech-debt/ecosystem-metrics-internal-account-exclusion-2026-06-14.md.
 *
 * STOPGAP STATUS: this list is the metric-exclusion source of truth UNTIL the
 * persistent `developers.isInternal` flag ships (see the doc above). When that
 * lands, the flag's one-time backfill MUST be derived from this same list so the
 * two never diverge, then metrics graduate to `WHERE NOT is_internal`.
 *
 * A denylist fails OPEN: a new internal account not covered here silently
 * re-inflates metrics. The DOMAIN rule auto-covers future @settlegrid.ai /
 * @alerterra.com accounts (fail-closed); personal-domain founder/seed accounts
 * come from configuration (INTERNAL_ACCOUNT_EMAILS) and the system principal's
 * third-party-domain email is listed explicitly below.
 *
 * ⚠ `settlegrid.com` was REMOVED from the domain rule (③ deep-audit A-1): it is a
 * THIRD-PARTY domain we do NOT own (a live debt platform, "XoBot"), so trusting
 * every `@settlegrid.com` address as "internal" is wrong — an attacker-controlled
 * signup on that domain would be silently classified internal (and, once the planned
 * `developers.isInternal` flag backfills from this list, could inherit trust). Only
 * the ONE legitimate internal account on that domain (the crawler system principal)
 * is listed explicitly. Migrate its email to `system@settlegrid.ai` so the domain
 * rule covers it, then drop the explicit entry.
 */

/** Org domains whose every address is internal (auto-covers future signups). */
export const INTERNAL_EMAIL_DOMAINS = ['settlegrid.ai', 'alerterra.com'] as const

/**
 * Third-party-domain internal account that must be listed explicitly (the
 * crawler system principal; see the note above). Not a personal address.
 */
export const INTERNAL_SYSTEM_EMAILS = [
  'system@settlegrid.com', // crawler system principal (legacy third-party-domain email — do NOT trust the DOMAIN)
] as const

/**
 * Personal-domain internal accounts (founder, admin, seed-data account) are
 * configuration, not source: `INTERNAL_ACCOUNT_EMAILS`, a comma- or
 * whitespace-separated list, kept in sync with `fleet_private.internal_emails`.
 *
 * FAILS CLOSED: these exclusions used to be source constants, so a missing or
 * blank variable must not silently count those accounts as external users.
 * `isInternalEmail` throws `InternalAccountsNotConfiguredError` in that case,
 * and metric jobs check `internalAccountsConfigured()` first and fail the run.
 */
export class InternalAccountsNotConfiguredError extends Error {
  constructor() {
    super('INTERNAL_ACCOUNT_EMAILS is not configured; refusing to classify accounts as external')
    this.name = 'InternalAccountsNotConfiguredError'
  }
}

function configuredInternalEmails(): string[] {
  return (process.env.INTERNAL_ACCOUNT_EMAILS ?? '')
    .split(/[\s,]+/)
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.includes('@'))
}

/** True when the personal-domain internal-account list is configured (non-empty). */
export function internalAccountsConfigured(): boolean {
  return configuredInternalEmails().length > 0
}

function internalEmailSet(): Set<string> {
  const configured = configuredInternalEmails()
  if (configured.length === 0) throw new InternalAccountsNotConfiguredError()
  return new Set<string>([...INTERNAL_SYSTEM_EMAILS.map((e) => e.toLowerCase()), ...configured])
}

/**
 * True if `email` belongs to an internal/seed/system account and should be
 * excluded from traction metrics. Matches the explicit list OR an internal
 * org domain. Null/blank/malformed → false (treated as external, fail-visible).
 * Throws InternalAccountsNotConfiguredError when INTERNAL_ACCOUNT_EMAILS is unset.
 */
export function isInternalEmail(email: string | null | undefined): boolean {
  const listed = internalEmailSet() // throws when unconfigured (fail closed), before any input shortcut
  if (!email) return false
  const e = email.trim().toLowerCase()
  if (listed.has(e)) return true
  const at = e.lastIndexOf('@')
  if (at === -1) return false
  const domain = e.slice(at + 1)
  // Gmail '+' aliases of a listed internal address (e.g. smoke-test accounts)
  // deliver to the same inbox, so they are internal too.
  if (domain === 'gmail.com') {
    const plus = e.indexOf('+')
    if (plus > 0 && plus < at && listed.has(`${e.slice(0, plus)}@${domain}`)) return true
  }
  return (INTERNAL_EMAIL_DOMAINS as readonly string[]).includes(domain)
}

/**
 * Developer slugs of internal operations accounts whose tools are test
 * fixtures (for example, the payout end-to-end check). These tools work
 * normally when called (proxy, SDK validate/meter, keys, balances) but are
 * not listed on any public listing or discovery surface. The exclusion is
 * applied by `excludeInternalTestToolsSql()` in lib/marketplace-visibility.ts.
 *
 * Matched by slug, not by email domain: the seed account and the system
 * principal that owns the crawled catalog are internal for metrics but
 * their tools are public and must stay listed.
 */
export const INTERNAL_TEST_DEVELOPER_SLUGS = ['settlegrid-support'] as const

/** True if `slug` is an internal test-only developer account. */
export function isInternalTestDeveloperSlug(slug: string | null | undefined): boolean {
  if (!slug) return false
  return (INTERNAL_TEST_DEVELOPER_SLUGS as readonly string[]).includes(slug)
}
