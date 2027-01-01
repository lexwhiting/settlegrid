import { db } from '@/lib/db'
import {
  complianceExports,
  developers,
  consumers,
  tools,
  invocations,
  apiKeys,
  developerApiKeys,
  payouts,
  webhookEndpoints,
  referrals,
  auditLogs,
  toolReviews,
  waitlistSignups,
  consumerSchedules,
  conversionEvents,
} from '@/lib/db/schema'
import { eq, ne, and, gte, desc, asc, inArray, isNotNull, sql } from 'drizzle-orm'
import { logger } from '@/lib/logger'
import { deleteSupabaseAuthUser } from '@/lib/supabase/admin'
import { isSystemPrincipal } from '@/lib/system-principal'
import { isLedgerPayerAnonymizeEnabled } from '@/lib/env'
import { assertNoSubscriptions, cancelSubscriptions, deletedDeveloperEmail, notedSubscriptions } from '@/lib/account-subscriptions'

// ---- Types ------------------------------------------------------------------

export type ComplianceRequestType = 'data-export' | 'data-deletion'
export type ComplianceEntityType = 'customer' | 'provider'
export type ComplianceStatus = 'pending' | 'processing' | 'completed' | 'failed'

// ---- GDPR Data Export -------------------------------------------------------

export async function requestDataExport(
  entityType: ComplianceEntityType,
  entityId: string
): Promise<{ id: string; status: ComplianceStatus }> {
  const [record] = await db
    .insert(complianceExports)
    .values({
      requestType: 'data-export',
      entityType,
      entityId,
      status: 'pending',
    })
    .returning({ id: complianceExports.id, status: complianceExports.status })

  logger.info('compliance.data_export_requested', {
    exportId: record.id,
    entityType,
    entityId,
  })

  return { id: record.id, status: record.status as ComplianceStatus }
}

// ---- GDPR Data Deletion (Right to Erasure) ----------------------------------

export async function requestDataDeletion(
  entityType: ComplianceEntityType,
  entityId: string
): Promise<{ id: string; status: ComplianceStatus }> {
  const [record] = await db
    .insert(complianceExports)
    .values({
      requestType: 'data-deletion',
      entityType,
      entityId,
      status: 'pending',
    })
    .returning({ id: complianceExports.id, status: complianceExports.status })

  logger.info('compliance.data_deletion_requested', {
    exportId: record.id,
    entityType,
    entityId,
  })

  return { id: record.id, status: record.status as ComplianceStatus }
}

// ---- Status Check -----------------------------------------------------------

export async function getExportStatus(
  exportId: string
): Promise<{
  id: string
  requestType: string
  entityType: string
  entityId: string
  status: ComplianceStatus
  resultUrl: string | null
  completedAt: Date | null
  createdAt: Date
} | null> {
  const [record] = await db
    .select()
    .from(complianceExports)
    .where(eq(complianceExports.id, exportId))
    .limit(1)

  if (!record) return null

  return {
    id: record.id,
    requestType: record.requestType,
    entityType: record.entityType,
    entityId: record.entityId,
    status: record.status as ComplianceStatus,
    resultUrl: record.resultUrl,
    completedAt: record.completedAt,
    createdAt: record.createdAt,
  }
}

// ---- Collect Developer Data (GDPR Article 20) --------------------------------

/**
 * Query all developer data from the database for a GDPR data export.
 * Returns a structured JSON object with profile, tools, invocations (last 90 days),
 * payouts, webhooks, referrals, and audit logs.
 */
/** Valid category keys for selective data export */
export type ExportCategory = 'profile' | 'tools' | 'invocations' | 'payouts' | 'webhooks' | 'audit_logs'

export const ALL_EXPORT_CATEGORIES: ExportCategory[] = [
  'profile', 'tools', 'invocations', 'payouts', 'webhooks', 'audit_logs',
]

export async function collectDeveloperData(
  developerId: string,
  categories?: ExportCategory[],
  days?: number,
): Promise<Record<string, unknown>> {
  const lookbackDays = days ?? 90
  const cutoffDate = new Date()
  cutoffDate.setDate(cutoffDate.getDate() - lookbackDays)

  const cats = new Set(categories ?? ALL_EXPORT_CATEGORIES)

  // Build parallel query array based on requested categories
  const queries: Promise<unknown>[] = []
  const queryKeys: string[] = []

  if (cats.has('profile')) {
    queryKeys.push('profile')
    queries.push(db.select().from(developers).where(eq(developers.id, developerId)).limit(1))
  }

  if (cats.has('tools')) {
    queryKeys.push('tools')
    queries.push(db.select().from(tools).where(eq(tools.developerId, developerId)).orderBy(desc(tools.createdAt)))
  }

  if (cats.has('invocations')) {
    queryKeys.push('invocations')
    queries.push(
      db
        .select({
          id: invocations.id,
          toolId: invocations.toolId,
          consumerId: invocations.consumerId,
          method: invocations.method,
          costCents: invocations.costCents,
          latencyMs: invocations.latencyMs,
          status: invocations.status,
          isTest: invocations.isTest,
          createdAt: invocations.createdAt,
        })
        .from(invocations)
        .innerJoin(tools, eq(invocations.toolId, tools.id))
        .where(and(eq(tools.developerId, developerId), gte(invocations.createdAt, sql`${cutoffDate.toISOString()}::timestamptz`)))
        .orderBy(desc(invocations.createdAt))
        .limit(10000)
    )
  }

  if (cats.has('payouts')) {
    queryKeys.push('payouts')
    queries.push(db.select().from(payouts).where(eq(payouts.developerId, developerId)).orderBy(desc(payouts.createdAt)))
  }

  if (cats.has('webhooks')) {
    queryKeys.push('webhooks')
    queries.push(
      db
        .select()
        .from(webhookEndpoints)
        .where(eq(webhookEndpoints.developerId, developerId))
        .orderBy(desc(webhookEndpoints.createdAt))
    )
  }

  // Referrals are included whenever profile or tools are requested
  if (cats.has('profile') || cats.has('tools')) {
    queryKeys.push('referrals')
    queries.push(db.select().from(referrals).where(eq(referrals.referrerId, developerId)).orderBy(desc(referrals.createdAt)))
  }

  if (cats.has('audit_logs')) {
    queryKeys.push('audit_logs')
    queries.push(
      db
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.developerId, developerId), gte(auditLogs.createdAt, sql`${cutoffDate.toISOString()}::timestamptz`)))
        .orderBy(desc(auditLogs.createdAt))
        .limit(5000)
    )
  }

  const results = await Promise.all(queries)

  // Build result map keyed by queryKeys
  const resultMap = new Map<string, unknown>()
  for (let i = 0; i < queryKeys.length; i++) {
    resultMap.set(queryKeys[i], results[i])
  }

  const output: Record<string, unknown> = {
    exportedAt: new Date().toISOString(),
    exportVersion: '1.1',
    categories: [...cats],
    lookbackDays,
  }

  if (resultMap.has('profile')) {
    const profileRows = resultMap.get('profile') as typeof developers.$inferSelect[]
    output.profile = profileRows[0]
      ? { ...profileRows[0], passwordHash: undefined }
      : null
  }
  if (resultMap.has('tools')) {
    output.tools = resultMap.get('tools')
  }
  if (resultMap.has('invocations')) {
    output.invocations = resultMap.get('invocations')
  }
  if (resultMap.has('payouts')) {
    output.payouts = resultMap.get('payouts')
  }
  if (resultMap.has('webhooks')) {
    const webhookRows = resultMap.get('webhooks') as typeof webhookEndpoints.$inferSelect[]
    output.webhookEndpoints = webhookRows.map((w) => ({
      ...w,
      secret: '[REDACTED]',
    }))
  }
  if (resultMap.has('referrals')) {
    output.referrals = resultMap.get('referrals')
  }
  if (resultMap.has('audit_logs')) {
    output.auditLogs = resultMap.get('audit_logs')
  }

  return output
}

// ---- Process Data Export (GDPR Article 20) ----------------------------------

/**
 * Process a data export request.
 * Queries all developer data from the database, encodes it as a base64 data URL,
 * and stores the result in the compliance_exports record.
 *
 * Status machine ((E), 2026-06-05): pending → processing → completed | failed.
 * - 'completed': re-runs are an idempotent NO-OP — returns the stored resultUrl
 *   (symmetry with processDataDeletion; GDPR Art. 20 processors retry).
 * - 'failed': RETRYABLE. processDataExport performs NO destructive write —
 *   collectDeveloperData is read-only and the only state is this export's own
 *   status row — so 'failed' implies nothing was persisted and a retry re-collects
 *   fresh. NB: unlike processDataDeletion there is NO db.transaction here; the
 *   retry-safety proof rests on read-only collection, not transactional atomicity.
 * - 'processing': guarded (throws) — another run is, or appears to be, in flight.
 */
export async function processDataExport(
  exportId: string,
  categories?: ExportCategory[],
  days?: number,
): Promise<{ status: ComplianceStatus; resultUrl: string | null }> {
  const [record] = await db
    .select()
    .from(complianceExports)
    .where(eq(complianceExports.id, exportId))
    .limit(1)

  if (!record) {
    throw new Error(`Export request not found: ${exportId}`)
  }

  if (record.requestType !== 'data-export') {
    throw new Error(`Not a data-export request: ${record.requestType}`)
  }

  if (record.status === 'completed') {
    // (E) idempotent no-op — the export already ran to completion. Re-runs
    // must not throw (symmetry with processDataDeletion). Returns the stored URL.
    logger.info('compliance.data_export_already_completed', { exportId })
    return { status: 'completed', resultUrl: record.resultUrl ?? null }
  }

  if (record.status === 'processing') {
    // Concurrency guard: another run is (or appears to be) in flight.
    throw new Error(`Export already in progress: ${exportId}`)
  }

  // 'pending' (first run) and 'failed' (retry) both proceed. Retry safety:
  // processDataExport performs NO destructive write — collectDeveloperData is
  // read-only and the only state is this export's own status row — so 'failed'
  // implies nothing was persisted and a retry re-collects fresh. (No db.transaction;
  // proof differs from processDataDeletion's atomicity proof — see build plan §1.6.)

  // Mark as processing
  await db
    .update(complianceExports)
    .set({ status: 'processing' })
    .where(eq(complianceExports.id, exportId))

  try {
    // Collect developer data (optionally filtered by categories and time range)
    const exportData = await collectDeveloperData(record.entityId, categories, days)

    // Encode the JSON as a base64 data URL for storage in the DB
    const jsonString = JSON.stringify(exportData, null, 2)
    const base64 = Buffer.from(jsonString, 'utf-8').toString('base64')
    const resultUrl = `data:application/json;base64,${base64}`

    await db
      .update(complianceExports)
      .set({
        status: 'completed',
        resultUrl,
        completedAt: new Date(),
      })
      .where(eq(complianceExports.id, exportId))

    logger.info('compliance.data_export_completed', {
      exportId,
      entityType: record.entityType,
      entityId: record.entityId,
      dataSizeBytes: jsonString.length,
    })

    return { status: 'completed', resultUrl }
  } catch (err) {
    await db
      .update(complianceExports)
      .set({ status: 'failed' })
      .where(eq(complianceExports.id, exportId))

    logger.error('compliance.data_export_failed', { exportId }, err)
    return { status: 'failed', resultUrl: null }
  }
}

// ---- Process Data Deletion (GDPR Article 17) --------------------------------

/**
 * Process a pending data deletion request.
 *
 * Deletes the developer's Supabase AUTH user (the `auth.users` row holding the
 * email/login identity) — BEFORE the DB transaction, since that is an external
 * call that cannot be transactional — then anonymizes the requesting developer's
 * own identifying PII at its source — the `developers` row (step 1: name, email,
 * bio, avatar, auth/Stripe linkage, notification webhooks) — and scrubs or
 * deletes the related consumer, API-key (REVOKED, not deleted — see INVOCATION
 * ROWS SURVIVE below), invocation-metadata, audit-log
 * (IP/UA/details — across the developer's own rows, the consumer twin's
 * consumerId-keyed rows, and cross-principal rows that name the developer as
 * their 'developer'/'developer_signup' resource), webhook, marketing-waitlist,
 * review (the consumer twin's comments + the developer's own review responses),
 * and tool rows (including each tool's source-repo/proxy/crawl-metadata infra
 * fields), in a single transaction. The Supabase auth user holds the email, so a deletion that only
 * nulled `developers.supabaseUserId` would leave the login identity alive; this
 * hard-deletes it (see {@link deleteSupabaseAuthUser}).
 *
 * Financial records (payouts, purchases, ledger_entries, settlement_batches) are
 * RETAINED for 7-year IRS / Stripe bookkeeping and are NOT rewritten here. They
 * reference the developer only by an internal developer ID — directly, via the
 * owning tool, or denormalized into a row's JSON (e.g. settlement_batches'
 * `disbursements`) — which now resolves to the anonymized `developers` row, so
 * they carry no developer-identifying PII of their own.
 *
 * KNOWN GAP / MINIMIZATION — `ledger_entries` additionally persists the anonymous
 * on-chain PAYER's raw EVM address in `operation_id` ({rail}:{network}:{payer}:{nonce})
 * and `metadata.payer`. This developer-deletion does NOT itself touch those
 * columns. A scheduled DATA-MINIMIZATION path (V-N3-erasure — the payer-anonymize
 * cron + admin backfill, gated behind LEDGER_PAYER_ANONYMIZE_ENABLED, DARK by
 * default) removes the raw payer AND the EIP-3009 nonce from `operation_id` and
 * nulls `metadata.payer` once a settlement row is terminal and past the retention
 * window. While that flag is OFF the columns are retained UN-scrubbed (the runtime
 * disclosure below says exactly that); the payer address remains PERMANENTLY
 * PUBLIC ON-CHAIN via `external_ref` (the settlement tx + its EIP-3009 event), so
 * this is data-MINIMIZATION, NOT erasure, and the lawful basis for the third-party
 * payer address remains unsettled (counsel pending). See
 * docs/tech-debt/v-n3-erasure-handoff-2026-06-18.md.
 *
 * INVOCATIONS PAYER (contrast) — the anonymous on-chain payer that SettleGrid
 * captures into `invocations.metadata` IS removed by THIS deletion when the
 * subject owns tools: step 4 below nulls the entire `invocations.metadata`
 * column for the subject's tools, removing the captured payer (and all other
 * metadata) from those invocation rows. It is therefore disclosed under
 * `anonymized`, NOT retained/minimized — unconditionally on deletion and
 * independent of any platform-wide minimization schedule. This is unlike
 * `ledger_entries`, a retained financial record kept for 7-year IRS/Stripe
 * bookkeeping that this deletion does not touch and that is only minimized
 * over time. The payer address itself stays permanently public ON-CHAIN via
 * the settlement transaction and its EIP-3009 authorization event, so the
 * null removes only SettleGrid's stored copy on the subject's tools' rows.
 *
 * INVOCATION ROWS SURVIVE — this deletion KEEPS the invocation rows (usage /
 * financial records), it does not delete them. `invocations.api_key_id` is
 * `NOT NULL … ON DELETE CASCADE`, so deleting the api_keys would cascade-destroy
 * those rows; steps 2-3 therefore REVOKE the api_keys (status='revoked', null
 * ip_allowlist) instead — the FK target survives, the cascade never fires, and
 * step 4 nulls the metadata on the surviving own-tool rows (foreign-tool rows
 * the twin called keep their metadata — disclosed in the resultUrl note below).
 * A revoked key cannot
 * authenticate: every lookup path (proxy + sdk/*) matches by key_hash AND rejects
 * status!=='active'. This also stops a consumer-twin's deletion from destroying
 * FOREIGN developers' invocation/usage history (cross-principal over-deletion):
 * those foreign-tool rows remain, keyed to the now-pseudonymized consumer (direct
 * identifiers removed in step 2 — still personal data, not erased) and to the
 * revoked api_key, and are disclosed under the resultUrl `retainedUnscrubbed`
 * column paths below.
 *
 * F-B1 (DC-13) DEACTIVATE-BEFORE-SCRUB — the revoke-not-delete fix above keeps the
 * api_key row alive, which re-opens a concurrent-insert window the OLD delete
 * incidentally closed: a request that authenticated BEFORE steps 2-3 commit could
 * INSERT a fresh invocation AFTER step 4 nulls metadata, landing payer-bearing PII
 * that escapes the scrub. The scrub txn's revokes/`tools.status='deleted'` only
 * commit at the END of the txn, so they cannot close it from inside. This deletion
 * therefore PRE-COMMITS both insert gates in their OWN `db.transaction`, BEFORE the
 * scrub txn (just below the toolIds capture): it revokes the SAME api_key sets
 * steps 2-3 target (consumerId∈ids for the SDK-meter gate) AND marks the subject's
 * tools `status='deleted'` (the proxy protocol/MPP inserts bypass api_keys via
 * sentinel ids and gate ONLY on `tool.status==='active'` — api_key revoke alone is
 * INSUFFICIENT). The captured `ids`/`toolIds` are reused verbatim (single source —
 * no re-derivation, DC-07); in-txn steps 2-3 + step 8 stay as idempotent backstops.
 * Once the pre-commit lands, every auth/tool lookup reads `revoked`/`deleted` and
 * rejects, so no NEW request can create a row the scrub misses. A BOUNDED residual
 * remains: a request already in flight at deletion (≤ the proxy's ~90s maxDuration)
 * can still persist ONE final own-tool invocation whose `metadata` is retained
 * until the data-retention job purges it — disclosed in the resultUrl
 * `anonymizedNote` below (the `anonymized: invocations.metadata` claim is honest for
 * every row that exists at scrub time; the in-flight residual is named, not hidden).
 *
 * DEFERRED — a developer-owned organization's `organizations.billing_email` is
 * likewise retained un-scrubbed here: it is a DISTINCT entity's data (an org that
 * may have other members), and whether/how to scrub organization data on member
 * deletion is unsettled, routed separately. It is disclosed in the resultUrl
 * `retainedUnscrubbed` (column path only) and this deletion does not touch
 * `organizations`/`organization_members`.
 *
 * V-N3 SLICE 5 — a developer-linked consumer twin's consumer-side data is erased
 * alongside the developer's, across the SET of ALL matching consumer rows (not a
 * single picked row). Step 2 anonymizes each matching row's
 * email/supabaseUserId/passwordHash AND nulls its financial/referral linkage
 * (`stripe_customer_id`, `default_payment_method_id`, `referral_code` — none of
 * which anchor commission/attribution: developer commission keys off
 * `referrals`/`invocations.referralCode`, and already-granted peer-invite credits
 * live in other consumers' balances + their `referredByConsumerId` id back-link),
 * deletes those rows' own consumerId-keyed API keys + cron schedules, and nulls
 * `conversion_events.metadata` — all gated on at least one matching row and
 * disclosed in the resultUrl `anonymized` (column paths only). The twin lookup is
 * normalized (lower()+trim, symmetric on both sides) and matches ALL rows whose
 * normalized email equals the developer's: `consumers.email` UNIQUE is on the RAW
 * value with no functional lower(email) index, so two+ case-variant rows for one
 * subject (`Bob@X.com` / `bob@x.com`) can coexist. The SAME captured row set drives
 * BOTH the pre-txn Supabase auth-user delete AND every in-txn scrub, so they cannot
 * split; each row is re-anonymized with its OWN id (`deleted-<id>@…`) to preserve
 * the per-row UNIQUE(email). `outcome_verifications.dispute_reason` is left
 * untouched: its `consumer_id` is a tool-supplied opaque identifier (not
 * `consumers.id`), so it cannot be reliably keyed to the subject here.
 *
 * Status machine (H1, 2026-06-05): pending → processing → completed | failed.
 * - 'completed': re-runs are an idempotent NO-OP (returns completed; GDPR
 *   Art. 17 processors retry). 'completed' is set ONLY inside the transaction
 *   below, AFTER a successful (or idempotent-already-done) auth-user delete, so
 *   'completed' ⇒ (Supabase auth user deleted or absent ∧ DB anonymized). A re-run
 *   on an already-anonymized subject is reconciled by the ③ already-erased guard
 *   (copies the authoritative disclosure, never re-scrubs) — see below.
 * - 'failed': RETRYABLE. THREE writes happen in order: (a) the pre-txn Supabase
 *   auth-user delete, (b) the F-B1 pre-commit deactivation (its OWN txn: revoke
 *   api_keys + mark the subject's tools deleted), then (c) the atomic
 *   anonymization transaction, with 'completed' set INSIDE that final txn. The
 *   auth-delete is IDEMPOTENT (a not-found user is treated as already-deleted)
 *   and the pre-commit deactivation is IDEMPOTENT (re-revoking an already-revoked
 *   key / re-deleting an already-deleted tool is a no-op), so a 'failed' retry is
 *   safe whichever write it failed at: a retry that finds the auth user already
 *   gone succeeds, the pre-commit re-applies harmlessly, and the scrub txn either
 *   never committed or — being the only path that sets 'completed' — already ran,
 *   in which case the idempotent-completed no-op short-circuits. Thus 'failed'
 *   implies the SCRUB txn never committed and a retry sees DB data pristine EXCEPT
 *   for the intended, idempotent F-B1 pre-commit deactivation (api_keys revoked +
 *   the subject's tools marked deleted, committed before the scrub). That is by
 *   design and DESIRABLE: once the pre-commit (b) has committed, a failed deletion
 *   leaves the account DEACTIVATED, not live — no new auth/invocation can land while
 *   the retry finishes the scrub. CAVEAT (honest scoping): a failure at (a) the
 *   pre-txn auth-delete, or in the dev/twin capture before it, lands 'failed' with
 *   the pre-commit (b) NOT yet run — the account is then still LIVE (keys active,
 *   tools active). That is still safe (nothing irreversible beyond the idempotent
 *   auth-delete has happened) and the idempotent retry re-runs (a)→(c) from the top.
 *   So 'failed' is ALWAYS retryable; it is DEACTIVATED specifically once (b) commits.
 *   PLAN SUBSCRIPTION: before (a), the developer's Stripe subscriptions are
 *   cancelled. A Stripe error there lands 'failed' before (a) to (c) have run:
 *   on a first run the person can still sign in and ask again, the Stripe ids are
 *   still on the row, and the cron retries as well. A retry after a later failure
 *   finds the subscription ended and moves on.
 * - 'processing': guarded (throws) — another run is, or appears to be, in
 *   flight. A run that crashed mid-flight may have ALREADY deleted the Supabase
 *   auth user (the auth-delete is pre-txn + idempotent, so this is safe to
 *   retry) and needs a manual status reset (see the H1 capstone runbook note).
 */
export async function processDataDeletion(
  exportId: string
): Promise<{ status: ComplianceStatus }> {
  const [record] = await db
    .select()
    .from(complianceExports)
    .where(eq(complianceExports.id, exportId))
    .limit(1)

  if (!record) {
    throw new Error(`Deletion request not found: ${exportId}`)
  }

  if (record.requestType !== 'data-deletion') {
    throw new Error(`Not a data-deletion request: ${record.requestType}`)
  }

  if (record.status === 'completed') {
    // H1: idempotent no-op — the deletion already ran to completion.
    logger.info('compliance.data_deletion_already_completed', { exportId })
    return { status: 'completed' }
  }

  if (record.status === 'processing') {
    // Concurrency guard: another run is (or appears to be) in flight.
    throw new Error(`Deletion already in progress: ${exportId}`)
  }

  // 'pending' (first run) and 'failed' (retry) both proceed — see the
  // status-machine docstring for the retry-safety proof.

  const developerId = record.entityId

  // Mark as processing
  await db
    .update(complianceExports)
    .set({ status: 'processing' })
    .where(eq(complianceExports.id, exportId))

  try {
    // Look up developer to get email for consumer cross-reference. Also select
    // supabaseUserId BEFORE the txn — txn step 1 NULLs it, so it must be
    // captured first (it identifies the Supabase auth.users row to delete).
    const [dev] = await db
      .select({
        id: developers.id,
        email: developers.email,
        slug: developers.slug,
        supabaseUserId: developers.supabaseUserId,
        stripeCustomerId: developers.stripeCustomerId,
        stripeSubscriptionId: developers.stripeSubscriptionId,
        noted: notedSubscriptions(developerId),
      })
      .from(developers)
      .where(eq(developers.id, developerId))
      .limit(1)

    if (!dev) {
      throw new Error(`Developer not found: ${developerId}`)
    }

    // ── ③ A-1 / DC-27 — SYSTEM-PRINCIPAL DELETION GUARD (the single chokepoint) ──
    //    The crawler/scan system developer (owns the ENTIRE crawled catalog, NULL
    //    supabaseUserId) is NEVER a GDPR data subject. It can only reach this
    //    function if it was ADOPTED — auth/callback's unconditional by-email relink
    //    binds it to any auth user who controls its email (historically on the
    //    THIRD-PARTY settlegrid.com domain) — then driven via the developer OR
    //    consumer erasure door, or the cron re-driver. Refuse BEFORE any scrub so NO
    //    caller can erase the catalog; this one chokepoint covers all three. Keyed on
    //    the stable slug (+ legacy email). Set 'failed' + a distinct security alert.
    if (isSystemPrincipal(dev)) {
      await db
        .update(complianceExports)
        .set({ status: 'failed' })
        .where(and(eq(complianceExports.id, exportId), ne(complianceExports.status, 'completed')))
      logger.error('compliance.data_deletion.system_principal_refused', {
        exportId,
        developerId,
        slug: dev.slug,
      })
      return { status: 'failed' }
    }

    // ── ③ ALREADY-ERASED IDEMPOTENCY GUARD (DC-13/DC-16/DC-17) ───────────────
    //    A re-run on an already-anonymized developer (the cron re-driving a leftover
    //    'failed'/stale row after a retry's row completed the scrub, or a reused-pending
    //    row re-driven) recomputes consumerMatched/deletedAuthUser=false from the MUTATED
    //    `developers` row → would persist a DEGRADED resultUrl OMITTING the
    //    consumerMatched-gated retainedUnscrubbed foreign-tool linkage
    //    (invocations.consumer_id/api_key_id/session_id/referral_code) which GENUINELY
    //    persists (revoke-not-delete keeps those rows) → an under-disclosing record of
    //    processing. Detect already-erased via the deterministic sentinel step 1 writes
    //    (keyed to THIS developerId — server-generated, not guessable/collidable) and
    //    short-circuit WITHOUT re-scrubbing, persisting the AUTHORITATIVE disclosure
    //    rather than a recompute. Step 1 (anonymize) and step 9 (completed + resultUrl)
    //    are the SAME txn, so an anonymized dev IMPLIES some data-deletion row committed
    //    that resultUrl: prefer THIS row's own resultUrl (its scrub committed, then a
    //    catch flipped it), else copy the EARLIEST data-deletion sibling carrying a
    //    resultUrl (the row whose txn actually erased the dev — a LATER row could itself
    //    be a pre-fix degraded copy, so never pick most-recent). The sibling search is
    //    SCOPED to requestType='data-deletion' for this entity, excluding self — NEVER a
    //    data-export row, whose resultUrl is a base64 PII blob. If the authoritative row
    //    was purged by the 30-day cron, persist NO degraded recompute (a null resultUrl
    //    honestly records the absence). Every write CASes on status so a concurrent
    //    completion is never reverted (re-read the row — the top-of-fn `record` may be
    //    stale under a concurrent re-drive of the same exportId).
    if (dev.email === deletedDeveloperEmail(developerId)) {
      const [cur] = await db
        .select({
          status: complianceExports.status,
          resultUrl: complianceExports.resultUrl,
          completedAt: complianceExports.completedAt,
        })
        .from(complianceExports)
        .where(eq(complianceExports.id, exportId))
        .limit(1)
      if (cur?.status === 'completed') {
        logger.info('compliance.data_deletion_already_completed', { exportId })
        return { status: 'completed' }
      }
      let authoritativeUrl = cur?.resultUrl ?? null
      if (!authoritativeUrl) {
        const [sibling] = await db
          .select({ resultUrl: complianceExports.resultUrl })
          .from(complianceExports)
          .where(
            and(
              eq(complianceExports.requestType, 'data-deletion'),
              eq(complianceExports.entityType, record.entityType),
              eq(complianceExports.entityId, developerId),
              ne(complianceExports.id, exportId),
              isNotNull(complianceExports.resultUrl),
            ),
          )
          .orderBy(asc(complianceExports.completedAt), asc(complianceExports.createdAt))
          .limit(1)
        authoritativeUrl = sibling?.resultUrl ?? null
      }
      await db
        .update(complianceExports)
        .set({ status: 'completed', resultUrl: authoritativeUrl, completedAt: cur?.completedAt ?? new Date() })
        .where(and(eq(complianceExports.id, exportId), ne(complianceExports.status, 'completed')))
      logger.info('compliance.data_deletion_already_erased_reconciled', {
        exportId,
        developerId,
        authoritativeDisclosure: authoritativeUrl !== null,
      })
      return { status: 'completed' }
    }

    // Capture ALL consumer rows whose NORMALIZED email matches the developer's,
    // ONCE, BEFORE the txn. This single captured set drives BOTH the pre-txn
    // Supabase auth-user delete AND every in-txn consumer-scoped scrub (reused via
    // `ids`), so the two operate on an IDENTICAL row set BY CONSTRUCTION and cannot
    // split (the prior pre-txn `db` vs in-txn `tx` re-select were separate
    // READ-COMMITTED snapshots that could diverge — F-3).
    //
    // V-N3 SLICE 5: consumer emails are stored heterogeneously — RAW via OAuth
    // (auth/callback) + newsletter, but lower()+trim() via ask/capture +
    // consumer/academic — and `consumers.email` UNIQUE is on the RAW value with NO
    // functional lower(email) index, so two+ case-variant rows for one subject
    // (Bob@X.com / bob@x.com) CAN coexist. A single-row LIMIT-1 lookup scrubs the
    // byte-exact row and LEAVES the sibling (F-1 under-deletion), de-references only
    // that row's supabaseUserId so the sibling's auth user can orphan (F-2), and
    // re-breaks the unconditional audit_logs disclosure. Match the NORMALIZED email
    // and operate on the FULL SET — no ORDER BY, no LIMIT — so the erasure is
    // universally complete (the byte-exact-first tie-break is no longer needed). The
    // trim() is on the COLUMN side too (symmetric with the already-trimmed `norm`),
    // closing the prior whitespace asymmetry.
    //
    // F-4 empty-email guard: when `norm` is '' the SELECT is SKIPPED entirely (the
    // set is empty). Running `lower(trim(email))=''` could match an UNRELATED
    // empty-email consumer row and pull its supabaseUserId into the irreversible
    // (non-rolled-back) pre-txn auth-delete — so the guard gates the CAPTURE, not
    // merely the writes.
    const norm = dev.email.toLowerCase().trim()
    const matchingConsumers =
      norm === ''
        ? []
        : await db
            .select({ id: consumers.id, supabaseUserId: consumers.supabaseUserId })
            .from(consumers)
            .where(sql`lower(trim(${consumers.email})) = ${norm}`)
    const ids = matchingConsumers.map((c) => c.id)
    const consumerMatched = ids.length > 0

    // ── End the plan subscription first ──────────────────────────────────────
    // This comes before the login removal, the deactivation and the wipe. If
    // Stripe fails, the throw lands in the catch below → 'failed', with the
    // login untouched and the Stripe ids still stored for the retry.
    await cancelSubscriptions({
      developerId,
      customerId: dev.stripeCustomerId,
      subscriptionId: dev.stripeSubscriptionId,
      noted: dev.noted,
    })

    // ── Delete the Supabase AUTH user(s) BEFORE the DB transaction ───────────
    // The auth-delete is an external network call that CANNOT be inside the DB
    // transaction. It MUST run before the txn so the only 'completed' write (set
    // INSIDE the txn) happens AFTER a successful (or idempotent-already-done)
    // auth-delete → 'completed' ⇒ (auth user deleted ∧ DB anonymized). A throw
    // here lands in the function's catch → status='failed' (retryable;
    // deleteSupabaseAuthUser is idempotent on a not-found user). A null/absent
    // id (API-key-only / seed developer who never linked Supabase auth) is
    // skipped — nothing to delete. The set spans EVERY matching consumer row's
    // supabaseUserId + the dev's (deduped, non-null), so no sibling's auth user
    // is left orphaned (F-2).
    const supabaseUserIds = [
      ...new Set(
        [
          dev.supabaseUserId,
          ...matchingConsumers.map((c) => c.supabaseUserId),
        ].filter((id): id is string => !!id)
      ),
    ]
    const deletedAuthUser = supabaseUserIds.length > 0
    for (const supabaseUserId of supabaseUserIds) {
      await deleteSupabaseAuthUser(supabaseUserId)
    }

    // V-N3-erasure: whether the scheduled payer-PII MINIMIZATION path is live.
    // The disclosure below is conditioned on this so it never claims a
    // minimization we are not performing (DC-16): while the flag is OFF the
    // ledger payer columns are genuinely retained un-scrubbed (the cron/backfill
    // no-op), so they stay in `retainedUnscrubbed`; only when ON do we disclose
    // the standing minimization posture. This developer-deletion never touches
    // those columns directly either way — the scheduled job does.
    const payerMinimizeEnabled = isLedgerPayerAnonymizeEnabled()

    // Get all tool IDs owned by this developer (needed for cascading deletes)
    const devTools = await db
      .select({ id: tools.id })
      .from(tools)
      .where(eq(tools.developerId, developerId))

    const toolIds = devTools.map((t) => t.id)

    // ── F-B1 (DC-13): pre-commit deactivation — close the concurrent-insert window ──
    //    The scrub txn below revokes api_keys (steps 2-3) and marks tools deleted
    //    (step 8), but those writes only commit at the END of the txn. Between an
    //    in-flight request's auth/tool read and that commit, a concurrent invocation
    //    INSERT could still land (key still 'active' OR tool still 'active'), writing
    //    fresh payer-bearing metadata AFTER step 4's metadata-null — a row that
    //    ESCAPES the scrub. Closing it requires de-authenticating BOTH insert gates
    //    BEFORE the scrub, in their OWN committed transaction:
    //      • SDK-meter paths gate on api_key.status — revoke the SAME key sets steps
    //        2-3 target (consumerId∈ids and toolId∈toolIds).
    //      • proxy protocol/MPP/x402 paths bypass api_keys entirely (sentinel key
    //        ids) and gate ONLY on tool.status==='active' (lookupToolBySlug at
    //        proxy/[slug]:1225/:1498) — so the subject's tools must be marked
    //        non-active too. An api_key revoke ALONE is INSUFFICIENT (handoff §13.1).
    //    Reuse the ALREADY-captured ids/toolIds (single source — no re-derivation,
    //    DC-07) with the SAME guards the in-txn steps use; status-only on tools
    //    (PII-null is left to step 8). In-txn steps 2-3 + step 8 stay as idempotent
    //    backstops. A failed scrub leaves this committed → the account is DEACTIVATED,
    //    not live (retry-safe; see the status-machine docstring). The ≤~90s in-flight
    //    residual is disclosed in the resultUrl `anonymizedNote` below.
    if (consumerMatched || toolIds.length > 0) {
      await db.transaction(async (preTx) => {
        if (consumerMatched) {
          await preTx
            .update(apiKeys)
            .set({ status: 'revoked', ipAllowlist: null })
            .where(inArray(apiKeys.consumerId, ids))
        }
        if (toolIds.length > 0) {
          await preTx
            .update(apiKeys)
            .set({ status: 'revoked', ipAllowlist: null })
            .where(inArray(apiKeys.toolId, toolIds))
          await preTx
            .update(tools)
            .set({ status: 'deleted' })
            .where(inArray(tools.id, toolIds))
        }
      })
    }

    await db.transaction(async (tx) => {
      // A checkout can finish after the subscriptions were cancelled, also the first
      // one of an account that had no Stripe ids. Its event cancels it, but may be
      // on its way, or Stripe may fail then. So ask Stripe again: if anything is
      // left, fail here, and the retry cancels it. The lock makes an event that
      // comes now, and other changes of the row, wait until this transaction is over.
      const [current] = await tx
        .select({ customerId: developers.stripeCustomerId, subscriptionId: developers.stripeSubscriptionId, noted: notedSubscriptions(developerId) })
        .from(developers)
        .where(eq(developers.id, developerId))
        .for('update')
      await assertNoSubscriptions({ developerId, ...current })

      // ── 1. Anonymize developer profile ─────────────────────────────
      await tx
        .update(developers)
        .set({
          name: '[Deleted]',
          email: deletedDeveloperEmail(developerId),
          publicBio: null,
          avatarUrl: null,
          passwordHash: null,
          supabaseUserId: null,
          slug: null,
          stripeConnectId: null,
          stripeCustomerId: null,
          stripeSubscriptionId: null,
          // The paid plan ended with the subscription cancelled above.
          tier: 'standard',
          notificationPreferences: {},
          // V-N3 SLICE 3: the developer's own Slack/Discord webhook URLs
          // ({ slack?, discord? }) are personal data — scrub alongside prefs.
          notificationWebhooks: {},
          publicProfile: false,
          updatedAt: new Date(),
        })
        .where(eq(developers.id, developerId))

      // ── 1b. Erase this developer's publisher API keys ──────────────
      // The developer row is anonymized (not deleted), so the ON DELETE
      // CASCADE on developer_api_keys never fires. Delete the credentials
      // explicitly — a "deleted" developer's publisher keys must not
      // remain able to authenticate PUT /api/tools/publish.
      await tx
        .delete(developerApiKeys)
        .where(eq(developerApiKeys.developerId, developerId))

      // ── 2. Anonymize consumer twin SET + erase its consumer-keyed PII/credentials ──
      //    Operates on the FULL set of matching consumer rows captured pre-txn
      //    (`ids`), reused here so the auth-delete and the DB scrub target the
      //    IDENTICAL row set by construction (no in-txn re-select, which could split
      //    from the pre-txn capture under READ-COMMITTED — F-3).
      if (consumerMatched) {
        // Anonymize EACH matching row with ITS OWN id. `consumers.email` is
        // notNull().unique() on the RAW value, so a single shared
        // `deleted-<id>@deleted.settlegrid.ai` string across N rows would COLLIDE →
        // UNIQUE violation → whole-txn rollback → the deletion silently never
        // `completed`s. A per-row loop keying each row's email to its OWN id keeps
        // every value unique; supabaseUserId / referralCode are nullable-unique, so
        // multiple NULLs are permitted (only `email` needs per-row uniqueness).
        //
        // V-N3 SLICE 4 rationale (unchanged): stripe_customer_id /
        // default_payment_method_id are nullable text with no consumer-side reader
        // keying off them for the subject (the developer's own stripeCustomerId is
        // nulled by step 1); referral_code is nullable (UNIQUE permits multiple
        // NULLs) and anchors NO commission/attribution — developer commission keys
        // off referrals.referralCode + invocations.referralCode (NEVER
        // consumers.referralCode), and already-granted peer-invite credits live
        // immutably in OTHER consumers' globalBalanceCents + their
        // referredByConsumerId back-link (an id, not the code). Nulling it only
        // prevents a NEW referee redeeming a deleted account's code (correct).
        for (const id of ids) {
          await tx
            .update(consumers)
            .set({
              email: `deleted-${id}@deleted.settlegrid.ai`,
              supabaseUserId: null,
              passwordHash: null,
              stripeCustomerId: null,
              defaultPaymentMethodId: null,
              referralCode: null,
            })
            .where(eq(consumers.id, id))
        }

        // REVOKE (do NOT delete) the twins' OWN API keys (consumerId-keyed live
        // credentials — consumer/keys inserts with consumerId=auth.id). A DELETE
        // here would cascade-destroy every `invocations` row these keys anchor
        // (invocations.api_key_id is NOT NULL ON DELETE CASCADE), including FOREIGN
        // developers' usage/financial history on tools the twin called —
        // contradicting step 4's "keep financial data" intent and making step 4 a
        // no-op. Setting status='revoked' fully de-authenticates the key on EVERY
        // lookup path (proxy + all sdk/* match inArray(keyHash,…) AND reject
        // status!=='active'), exactly how live revocation works
        // (consumer/keys/[id]/route.ts:63 sets status only), while keeping the FK
        // target alive so the invocation rows SURVIVE. Also null ip_allowlist (a
        // nullable jsonb that can hold IP/CIDR PII). keyHash/keyPrefix are NOT NULL
        // (and keyHash is UNIQUE) so they are LEFT intact — the one-way credential
        // hash is not personal data and the status gate already renders it inert.
        // Idempotent on retry. inArray over the captured set (gated on
        // consumerMatched, so never an empty-array inArray).
        await tx
          .update(apiKeys)
          .set({ status: 'revoked', ipAllowlist: null })
          .where(inArray(apiKeys.consumerId, ids))

        // Delete the twins' cron schedules: payload jsonb is unvalidated free-form
        // (can embed consumer PII) and a scheduled job has no financial-retention
        // basis (mirrors the webhook_endpoints delete in step 6).
        await tx.delete(consumerSchedules).where(inArray(consumerSchedules.consumerId, ids))

        // Null conversion_events.metadata — free-form jsonb the consumer supplies
        // (consumer/conversion-events writes body.metadata on a row keyed
        // consumerId=auth.id, a uuid FK to consumers.id) with no retention basis;
        // the row's event/tier analytics (non-PII) stay for the developer's funnel.
        // Mirrors the invocations.metadata scrub (step 4). NOTE: outcome_
        // verifications.disputeReason is deliberately NOT scrubbed here — its
        // consumerId is a tool-supplied opaque external id (z.string().min(1) from
        // the SDK body at api/outcomes:47, no FK / no auth binding to consumers.id),
        // so a consumers.id-keyed scrub cannot reliably target the subject's rows
        // and disclosing it as anonymized would risk a false claim (DC-16).
        await tx
          .update(conversionEvents)
          .set({ metadata: null })
          .where(inArray(conversionEvents.consumerId, ids))
      }

      // ── 2b. Delete the developer's marketing-waitlist signups ──────
      //    waitlist_signups has no developer FK; it is keyed only by email.
      //    Match the writer's normalization (api/waitlist stores
      //    email.toLowerCase().trim()) so a mixed-case developer email still
      //    matches — a raw-case match would leave the row (and make the
      //    'waitlist_signups' disclosure a false claim). Keyed on the RAW
      //    dev.email captured pre-txn (developers.email is anonymized by step 1
      //    above, so it must NOT be re-selected here). DELETE (not anonymize):
      //    a marketing signup with no dependents. Idempotent on a failed retry
      //    (the txn rolled back ⇒ rows still present; already-gone ⇒ 0 rows).
      //    The one-email-per-identity assumption (shared by the consumer lookup)
      //    means this also covers the consumer twin's signup — no second capture.
      const deletedWaitlistRows = await tx
        .delete(waitlistSignups)
        .where(sql`lower(${waitlistSignups.email}) = ${dev.email.toLowerCase().trim()}`)
        .returning({ id: waitlistSignups.id })
      const deletedWaitlist = deletedWaitlistRows.length > 0

      // ── 3. Revoke API keys for this developer's tools ──────────────
      //    Same revoke-not-delete rationale as step 2, toolId-keyed this time:
      //    DELETE-ing these keys would cascade-destroy the subject's tools'
      //    invocation rows BEFORE step 4 can null their metadata. status='revoked'
      //    de-authenticates the key; the surviving (revoked) row keeps the
      //    invocations.api_key_id FK target alive. Null ip_allowlist; leave the
      //    NOT-NULL keyHash/keyPrefix intact (rendered inert by the status gate).
      if (toolIds.length > 0) {
        await tx
          .update(apiKeys)
          .set({ status: 'revoked', ipAllowlist: null })
          .where(inArray(apiKeys.toolId, toolIds))
      }

      // ── 4. Null PII metadata on invocations (rows are KEPT — financial data) ──
      //    These rows now SURVIVE the deletion: steps 2-3 revoke (not delete) the
      //    api_keys, so the invocations.api_key_id ON DELETE CASCADE never fires.
      //    Null only the free-form metadata jsonb on the subject's tools' rows; the
      //    usage/cost/financial columns are retained. (Foreign-tool rows the twin
      //    called are NOT in toolIds, so their metadata is untouched here — that
      //    pseudonymous retention is disclosed in retainedUnscrubbed/Note below.)
      if (toolIds.length > 0) {
        await tx
          .update(invocations)
          .set({ metadata: null })
          .where(inArray(invocations.toolId, toolIds))
      }

      // ── 5. Scrub IP/UA + details from audit logs ───────────────────
      //    V-N3 SLICE 3: `details` retains the developer's RAW EMAIL on
      //    auth.login rows ({ provider, email }) and may embed PII in other
      //    action shapes — null the whole column (SAFE-COMPLETE; every reader
      //    handles null) alongside ipAddress/userAgent, same developerId scope.
      await tx
        .update(auditLogs)
        .set({ ipAddress: null, userAgent: null, details: null })
        .where(eq(auditLogs.developerId, developerId))

      // ── 5b. Scrub the consumer twin's OWN audit rows (consumerId-keyed) ─
      //    V-N3 SLICE 3 RECOVERY (F-1): audit_logs has a `consumerId` column;
      //    consumer-keyed writers (e.g. consumer/budget, consumer/keys) hold the
      //    SUBJECT-as-consumer's IP/UA and may embed PII in `details`. Step 5
      //    keys on developerId ONLY, so these survive it — leaving the
      //    UNCONDITIONAL 'audit_logs.details' disclosure FALSE for a developer
      //    who also has a consumer account. When a twin exists, scrub its rows on
      //    the same whole-column basis (the twin is the same data subject) — across
      //    ALL matching consumer rows (inArray over the captured set).
      if (consumerMatched) {
        await tx
          .update(auditLogs)
          .set({ ipAddress: null, userAgent: null, details: null })
          .where(inArray(auditLogs.consumerId, ids))
      }

      // ── 5c. Scrub CROSS-PRINCIPAL audit rows that NAME the subject ──
      //    V-N3 SLICE 3 RECOVERY (F-1, DC-16): a DIFFERENT principal (an admin)
      //    can write an audit row ABOUT this developer carrying the subject's
      //    raw email in `details` — CONFIRMED at admin/chargeback-watch/unpause
      //    (developerId=admin, resourceType='developer', resourceId=<subject>,
      //    details.targetDeveloperEmail=<subject email>). Such rows are keyed to
      //    the admin's developerId, so step 5 never reaches them — and the full
      //    audit_logs PII census (38 writers, all 3 keying paths) found this is
      //    the ONLY writer that puts a developer-subject's PII into a
      //    foreign-keyed row, always as the 'developer'/'developer_signup'
      //    resource. Null `details` on every row that names the subject as that
      //    resource, so the unconditional 'audit_logs.details' claim is TRUE.
      //    Only `details` is nulled here (NOT ip/ua): on a cross-principal row
      //    the IP/UA belong to the ACTING principal, not the subject — the
      //    subject's PII lives only in `details`. RULING (DC-13 over-scrub
      //    trade-off, handoff F-1 Option A): nulling the whole `details` also
      //    drops the admin's collateral (adminEmail/note) — ACCEPTED: GDPR
      //    erasure of the subject's PII dominates, and the admin's own email
      //    survives on their developerId-keyed rows. Subject-keyed 'developer'
      //    rows (the subject's own settings updates) are already nulled by
      //    step 5 — re-nulling them here is idempotent.
      await tx
        .update(auditLogs)
        .set({ details: null })
        .where(
          and(
            inArray(auditLogs.resourceType, ['developer', 'developer_signup']),
            eq(auditLogs.resourceId, developerId),
          ),
        )

      // ── 6. Delete webhook endpoints (may reveal infrastructure URLs) ─
      await tx
        .delete(webhookEndpoints)
        .where(eq(webhookEndpoints.developerId, developerId))

      // ── 7. Anonymize tool reviews written by the developer's consumer ─
      //    Reviews are authored by consumers, not the developer, but if the
      //    developer also has a consumer account, anonymize those reviews — across
      //    ALL matching consumer rows (inArray over the captured set).
      if (consumerMatched) {
        await tx
          .update(toolReviews)
          .set({ comment: null })
          .where(inArray(toolReviews.consumerId, ids))
      }

      // ── 7b. Anonymize the developer's OWN review responses ─────────
      //    V-N3 SLICE 3 RECOVERY (F-2): tool_reviews.developer_response +
      //    developer_responded_at hold free text the SUBJECT authored — the
      //    developer's public reply on reviews of THEIR OWN tools, written via
      //    dashboard/developer/reviews/[id]/respond (keyed via tools.developerId).
      //    These rows are keyed to the developer's TOOLS, not the consumer twin,
      //    so step 7's consumerId-scoped scrub never touches them and a
      //    '[Deleted]' developer's replies (which can embed contact info) would
      //    survive. Distinct WHERE from step 7 (keys on toolId ∈ toolIds). Null
      //    ONLY the response columns — rating/comment on these rows are OTHER
      //    consumers' authored data and are RETAINED. Idempotent (null-on-retry).
      if (toolIds.length > 0) {
        await tx
          .update(toolReviews)
          .set({ developerResponse: null, developerRespondedAt: null })
          .where(inArray(toolReviews.toolId, toolIds))
      }

      // ── 8. Mark tools as deleted, clear description/health endpoint ─
      //    V-N3 SLICE 3: also null the PII-linked infra fields — sourceRepoUrl
      //    (a github.com/<handle>/… URL embedding the dev's handle), proxyEndpoint
      //    (the dev's infra URL), crawlMetadata (jsonb that can embed crawled
      //    author/contact data). Product-safe on these status='deleted' rows: no
      //    developer-owned status='template' write path exists (so they are never
      //    a template-download target), and proxy/stats only COUNTs the endpoint,
      //    never returns its value. PRESERVE name/slug — product-artifact identity
      //    (over-scrub would break invocation/purchase/review history + the URL key).
      if (toolIds.length > 0) {
        await tx
          .update(tools)
          .set({
            status: 'deleted',
            description: null,
            healthEndpoint: null,
            sourceRepoUrl: null,
            proxyEndpoint: null,
            crawlMetadata: null,
            updatedAt: new Date(),
          })
          .where(inArray(tools.id, toolIds))
      }

      // ── 9. Mark compliance export as completed ─────────────────────
      await tx
        .update(complianceExports)
        .set({
          status: 'completed',
          resultUrl: JSON.stringify({
            anonymized: [
              'developers',
              // V-N3 SLICE 3: the developer's Slack/Discord webhook URLs, reset
              // to {} in step 1 (unconditional — the developer row always updates).
              'developers.notification_webhooks',
              // The Supabase auth.users row (email/login identity) was HARD
              // deleted pre-txn — gated on a linked auth-user id being present
              // (deletedAuthUser). An already-gone user is absorbed as a 404, so
              // this records the END STATE "no live auth user for this identity",
              // not which run performed the delete.
              ...(deletedAuthUser ? ['supabase_auth_user'] : []),
              'developer_api_keys',
              ...(consumerMatched ? ['consumers'] : []),
              // V-N3 SLICE 4: the consumer twin's financial/referral linkage is now
              // SCRUBBED (step-2 .set() nulls them), not retained — so these paths
              // move from retainedUnscrubbed → anonymized, gated IDENTICALLY to their
              // scrub (consumerMatched = ≥1 matching consumer row). conversion_events.
              // metadata is the consumer's free-form jsonb, also nulled when a twin
              // exists. A path entry discloses the column was PROCESSED (DC-11 column
              // PATHS only), not how many rows existed.
              ...(consumerMatched
                ? [
                    'consumers.stripe_customer_id',
                    'consumers.default_payment_method_id',
                    'consumers.referral_code',
                    'consumer_schedules',
                    'conversion_events.metadata',
                  ]
                : []),
              // V-N3 SLICE 3: marketing-waitlist rows — gated on the DELETE having
              // matched rows (most developers never joined the waitlist), so this
              // never claims a scrub that did not happen.
              ...(deletedWaitlist ? ['waitlist_signups'] : []),
              // V-N3-erasure (contrast): step 4 nulls the entire
              // invocations.metadata column for the subject's tools, which also
              // removes the SettleGrid-captured anonymous on-chain payer from
              // those protocol-invocation rows. Gated on the subject owning tools
              // (toolIds.length > 0, identical to step 4). The payer stays
              // permanently public on-chain (the settlement tx + its EIP-3009
              // event); this nulls only SettleGrid's stored copy.
              ...(toolIds.length > 0 ? ['invocations.metadata'] : []),
              // V-N3-deletion-cascade: api_keys are REVOKED (steps 2-3, NOT deleted —
              // status='revoked', ip_allowlist nulled) for the developer's tools
              // (toolId-keyed) AND for the consumer twin (consumerId-keyed); the PII
              // ip_allowlist is nulled and the key de-authenticated, so listing it
              // under `anonymized` is honest when EITHER gate fires.
              ...(toolIds.length > 0 || consumerMatched ? ['api_keys'] : []),
              'audit_logs.ip_address',
              'audit_logs.user_agent',
              // V-N3 SLICE 3: audit-log details (held the dev's raw login email),
              // nulled in step 5 (unconditional — same developerId scope as IP/UA).
              'audit_logs.details',
              'webhook_endpoints',
              ...(consumerMatched ? ['tool_reviews'] : []),
              // V-N3 SLICE 3 RECOVERY (F-2): the developer's OWN review responses
              // (tool_reviews.developer_response/developer_responded_at), nulled in
              // step 7b — gated on the dev owning tools (step 7b only runs then).
              // Distinct from the consumer-`comment` scrub ('tool_reviews' above).
              ...(toolIds.length > 0 ? ['tool_reviews.developer_response'] : []),
              // V-N3 SLICE 3: tool PII-infra fields — gated on the dev owning tools
              // (mirrors the existing 'tools' gating; step 8 only runs then).
              ...(toolIds.length > 0
                ? ['tools', 'tools.source_repo_url', 'tools.proxy_endpoint', 'tools.crawl_metadata']
                : []),
            ],
            retained: ['payouts', 'purchases', 'ledger_entries', 'settlement_batches'],
            // V-N3-erasure: ledger_entries ALSO persists the anonymous on-chain
            // payer's raw EVM address in the columns below. The disclosure of those
            // two paths is CONDITIONED on the minimization flag so it never
            // overstates (DC-16): flag OFF → retained UN-scrubbed here (the cron +
            // backfill no-op); flag ON → moved to `minimized` (a scheduled job
            // removes the raw payer+nonce from operation_id and nulls metadata.payer
            // once a row is terminal + past the retention window). EITHER way the
            // address stays PERMANENTLY PUBLIC ON-CHAIN via external_ref, so it is
            // MINIMIZATION, not erasure — and this developer-deletion never touches
            // those columns itself. Column PATHS only — never row values.
            retainedUnscrubbed: [
              // The two ledger payer-address paths are retained UN-scrubbed ONLY
              // while the minimization flag is OFF; when ON they move to `minimized`
              // (mirrors the SLICE-4 consumer-linkage retainedUnscrubbed→anonymized
              // gating above — a path conditionally bucketed by whether its scrub ran).
              ...(payerMinimizeEnabled
                ? []
                : ['ledger_entries.operation_id', 'ledger_entries.metadata.payer']),
              // V-N3-deletion-cascade: with the api_keys REVOKED (not deleted, steps
              // 2-3), invocation rows now SURVIVE — including FOREIGN developers' rows
              // where the subject's consumer-twin was the caller. Those rows stay
              // keyed to the now-pseudonymized consumer (direct identifiers removed in
              // step 2) and to the surviving (revoked) api_key; this deletion does not
              // scrub them (they are the foreign developer's retained usage/billing
              // records). consumer_id/api_key_id are the pseudonymous linkage;
              // session_id/referral_code are caller-supplied usage context kept intact
              // (referral_code anchors a foreign developer's commission — see step 2).
              // Column PATHS only (DC-11); gated on a matched twin (without one there
              // are no twin-keyed foreign-tool rows to disclose). The own-tool
              // metadata column is disclosed solely under `anonymized` (nulled by
              // step 4) — never double-listed here; the foreign-tool metadata
              // retention is covered in retainedUnscrubbedNote prose only.
              ...(consumerMatched
                ? [
                    'invocations.consumer_id',
                    'invocations.api_key_id',
                    'invocations.session_id',
                    'invocations.referral_code',
                  ]
                : []),
              // V-N3 SLICE 3: a distinct entity's data, DEFERRED (not scrubbed
              // here). Column PATH only — never a row value. Factual posture, no
              // lawful-basis conclusion (see retainedUnscrubbedNote). Always
              // retained here, independent of the payer-minimization flag.
              'organizations.billing_email',
            ],
            // V-N3-erasure: when the minimization path is LIVE (flag ON), disclose
            // the two payer-address paths as MINIMIZED — not erased (the address
            // stays public on-chain). Absent while the flag is OFF (nothing is
            // minimized; the paths stay in retainedUnscrubbed above).
            ...(payerMinimizeEnabled
              ? {
                  minimized: ['ledger_entries.operation_id', 'ledger_entries.metadata.payer'],
                  minimizedNote:
                    "These columns hold the anonymous on-chain payer's raw EVM address. SettleGrid minimizes its DIRECT retention of it: once a settlement row is terminal and past the retention window, a scheduled job removes the payer (and the EIP-3009 nonce) from operation_id and nulls metadata.payer. The address remains PERMANENTLY PUBLIC ON-CHAIN via external_ref (the settlement transaction and its EIP-3009 authorization event), so this is data MINIMIZATION, not erasure; rows still inside the retention window retain the address until they age out.",
                }
              : {}),
            // ③ deep-audit F1: the foreign-tool-invocation clause is GATED on
            // `consumerMatched`. Without a consumer twin, step 2 never ran and there are
            // no twin-keyed foreign-tool rows, so asserting their retention + a step-2
            // pseudonymization would be a FALSE PARTICULAR in the persisted record. Both
            // flag branches keep the literal clause in source (inside the conditional),
            // so the source-text honesty pins (compliance-honesty-regression.test.ts)
            // stay valid; the runtime omission for no-twin subjects is pinned in the
            // integration test ("NO-TWIN DISCLOSURE (F1)").
            retainedUnscrubbedNote: payerMinimizeEnabled
              ? `organizations.billing_email belongs to a distinct entity (an organization, which may have other members) and is not scrubbed by this developer-deletion; whether and how to scrub organization data on member deletion is unsettled and routed separately. The anonymous on-chain payer address (ledger_entries.operation_id / metadata.payer) is disclosed under \`minimized\` / \`minimizedNote\` above.${consumerMatched ? " Invocation rows on other developers' tools (invocations.consumer_id / api_key_id / session_id / referral_code) survive as those developers' retained usage and billing records; they remain keyed to the consumer row this deletion pseudonymizes (direct identifiers removed in step 2 — still personal data, not erased) and to the revoked api_key, and this developer-deletion does not scrub them; invocations.metadata is nulled (step 4) only on the subject's own tools, so on other developers' tools it is retained un-scrubbed and may hold the captured on-chain payer (the subject's own EVM address) and free-form caller context — still personal data, not erased; the basis and any erasure path for this pseudonymous linkage are unsettled (counsel pending)." : ''}`
              : `The fields above retain the anonymous on-chain payer's EVM address; this deletion does not scrub them. Lawful basis and any erasure path are unsettled (counsel pending). organizations.billing_email belongs to a distinct entity (an organization, which may have other members) and is not scrubbed by this developer-deletion; whether and how to scrub organization data on member deletion is unsettled and routed separately.${consumerMatched ? " Invocation rows on other developers' tools (invocations.consumer_id / api_key_id / session_id / referral_code) survive as those developers' retained usage and billing records; they remain keyed to the consumer row this deletion pseudonymizes (direct identifiers removed in step 2 — still personal data, not erased) and to the revoked api_key, and this developer-deletion does not scrub them; invocations.metadata is nulled (step 4) only on the subject's own tools, so on other developers' tools it is retained un-scrubbed and may hold the captured on-chain payer (the subject's own EVM address) and free-form caller context — still personal data, not erased; the basis and any erasure path for this pseudonymous linkage are unsettled (counsel pending)." : ''}`,
            toolCount: toolIds.length,
            // V-N3-deletion-wiring F-B1 (§13.2A): the `anonymized` entry
            // 'invocations.metadata' is a positive "nulled" claim. It is honest for
            // every own-tool row that exists at scrub time, but the F-B1 pre-commit
            // (api_keys revoked + the subject's tools marked deleted BEFORE the
            // scrub) cannot retract a request that was ALREADY IN FLIGHT when the
            // deletion ran. Such a request (bounded by the proxy's ~90s maxDuration)
            // may persist ONE final own-tool invocation whose metadata lands after
            // step 4 and is retained until the data-retention job purges it. Disclose
            // that bounded residual here rather than overstate the metadata-null
            // (DC-16). Gated on the subject owning tools (no own-tool rows otherwise).
            ...(toolIds.length > 0
              ? {
                  anonymizedNote:
                    "invocations.metadata is nulled (step 4) for every own-tool row that exists when the deletion runs. The api_keys are revoked and the subject's tools marked deleted BEFORE the scrub, so no NEW request can create an un-nulled metadata row after step 4; but a request already in flight at deletion time (up to the proxy's ~90s max request duration) may persist one final own-tool invocation whose metadata is retained until purged by the scheduled data-retention job (or kept indefinitely where the tool owner's log-retention is set to keep-forever).",
                }
              : {}),
          }),
          completedAt: new Date(),
        })
        .where(eq(complianceExports.id, exportId))
    })

    logger.info('compliance.data_deletion_completed', {
      exportId,
      entityType: record.entityType,
      entityId: developerId,
      toolCount: toolIds.length,
    })

    return { status: 'completed' }
  } catch (err) {
    // ③ idem-2 — COMPARE-AND-SET: only flip to 'failed' if NOT already 'completed'. A
    // throw AFTER the scrub txn committed but before the return (e.g. a lost commit-ack
    // / a post-commit throw) would otherwise revert a genuinely-completed deletion to
    // 'failed', which the endpoint's find-or-reuse (ne(status,'failed')) then re-creates
    // and the cron re-drives — re-feeding the already-erased re-run path. Mirrors the
    // cron reset's CAS.
    await db
      .update(complianceExports)
      .set({ status: 'failed' })
      .where(and(eq(complianceExports.id, exportId), ne(complianceExports.status, 'completed')))

    logger.error('compliance.data_deletion_failed', { exportId }, err)
    return { status: 'failed' }
  }
}
