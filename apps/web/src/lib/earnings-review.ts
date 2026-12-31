import { and, desc, eq, gt, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { auditLogs, developers } from '@/lib/db/schema'

/**
 * Earnings that wait for a review. A developer is credited for every paid call. When the
 * money came from the general credit of a buyer who was granted credit, the same UPDATE
 * also adds it to `underReviewCents`. A payout leaves that part in the balance until an
 * admin approves it.
 */

/** Spread into the UPDATE that credits a developer. */
export const addToReview = (cents: number, isFromGrantedCredit: boolean | undefined) =>
  isFromGrantedCredit ? { underReviewCents: sql`${developers.underReviewCents} + ${cents}` } : {}

/** The part of a balance that can be paid out now. A reversed transfer can leave less than the part under review. */
export const payableCents = (balanceCents: number, underReviewCents: number) =>
  Math.max(0, balanceCents - (underReviewCents || 0))

/** Every developer with earnings under review, largest amount first. */
export async function listEarningsUnderReview() {
  return db
    .select({ developerId: developers.id, developerEmail: developers.email, cents: developers.underReviewCents })
    .from(developers)
    .where(gt(developers.underReviewCents, 0))
    .orderBy(desc(developers.underReviewCents))
}

/**
 * Approves the earnings of one developer, so that the next payout includes them. The
 * balance doesn't change. Approves only the amount the admin saw, and only together with
 * its audit log entry. Returns false, with nothing changed, when the amount is different.
 */
export async function approveEarnings(developerId: string, expectedCents: number, adminId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const approved = await tx
      .update(developers)
      .set({ underReviewCents: 0, updatedAt: sql`now()` })
      .where(and(eq(developers.id, developerId), eq(developers.underReviewCents, expectedCents)))
      .returning({ id: developers.id })
    if (approved.length === 0) return false
    await tx.insert(auditLogs).values({
      developerId: adminId,
      action: 'earnings_review.approve',
      resourceType: 'developer',
      resourceId: developerId,
      details: { approvedCents: expectedCents },
    })
    return true
  })
}
