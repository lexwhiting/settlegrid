import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { developers, invocations, tools } from '@/lib/db/schema'

/**
 * Earnings held for review. A call paid from the general credit of a buyer who received
 * a credit grant doesn't add to the developer's balance when it is charged. Its record is
 * marked instead, and an admin releases the money. The mark is the only record of money
 * that may still be owed, so the retention purge must skip marked records.
 */
export const HELD_MARK = { earningsHeld: true }

/** True for a call whose earnings wait for review. Never null. */
export const isHeld = () => sql`COALESCE(${invocations.metadata}->>'earningsHeld', 'false') = 'true'`

const heldTotal = () => sql<number>`COALESCE(SUM(${invocations.costCents}), 0)::int`

/** What waits for review for one developer, in cents. */
export async function heldEarningsCents(developerId: string): Promise<number> {
  const [row] = await db
    .select({ cents: heldTotal() })
    .from(invocations)
    .innerJoin(tools, eq(tools.id, invocations.toolId))
    .where(and(eq(tools.developerId, developerId), isHeld()))
  return row?.cents ?? 0
}

/** Every developer with earnings that wait for review, largest amount first. */
export async function listHeldEarnings() {
  return db
    .select({
      developerId: developers.id,
      developerEmail: developers.email,
      cents: heldTotal(),
      calls: sql<number>`COUNT(*)::int`,
      buyers: sql<number>`COUNT(DISTINCT ${invocations.consumerId})::int`,
    })
    .from(invocations)
    .innerJoin(tools, eq(tools.id, invocations.toolId))
    .innerJoin(developers, eq(developers.id, tools.developerId))
    .where(isHeld())
    .groupBy(developers.id, developers.email)
    .orderBy(desc(heldTotal()))
}

class AmountChanged extends Error {}

/**
 * Adds a developer's held earnings to their balance. Releases exactly the amount the
 * admin saw: if calls were added or released since, nothing changes and it returns false.
 */
export async function releaseHeldEarnings(developerId: string, expectedCents: number): Promise<boolean> {
  try {
    await db.transaction(async (tx) => {
      const released = await tx
        .update(invocations)
        .set({
          metadata: sql`${invocations.metadata} || jsonb_build_object('earningsHeld', false, 'earningsReleasedAt', now())`,
        })
        .where(
          and(
            inArray(invocations.toolId, tx.select({ id: tools.id }).from(tools).where(eq(tools.developerId, developerId))),
            isHeld(),
          ),
        )
        .returning({ cents: invocations.costCents })
      const cents = released.reduce((sum, call) => sum + call.cents, 0)
      if (cents === 0 || cents !== expectedCents) throw new AmountChanged()
      await tx
        .update(developers)
        .set({ balanceCents: sql`${developers.balanceCents} + ${cents}`, updatedAt: sql`now()` })
        .where(eq(developers.id, developerId))
    })
    return true
  } catch (err) {
    if (err instanceof AmountChanged) return false
    throw err
  }
}
