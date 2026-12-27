/**
 * The buyer's spending limit for one tool, by one rule for every SDK route:
 * validate-key reports what the limit leaves, and the meter routes apply it to a charge.
 */
export interface PeriodSpend {
  /** Null when the buyer has set no limit. */
  limitCents: number | null
  period: string | null
  spentCents: number
  /** When the current period ends. Null when no period is set. */
  resetAt: Date | null
}

const PERIOD_DAYS: Record<string, number> = { daily: 1, weekly: 7, monthly: 30 }

/** The largest number the stored total can hold (PostgreSQL integer). */
const MAX_CENTS = 2_147_483_647

const hasEnded = (held: PeriodSpend) => held.resetAt != null && held.resetAt <= new Date()

/** What the buyer can still spend on the tool in this period. Infinity without a limit. */
export function leftInPeriodCents(held: PeriodSpend | undefined): number {
  if (held?.limitCents == null) return Infinity
  return Math.max(0, held.limitCents - (hasEnded(held) ? 0 : held.spentCents))
}

/**
 * The stored values after a charge: counted in the current period, or the first of the
 * next one. Without a limit the total can reach MAX_CENTS, and it stays there. Check
 * leftInPeriodCents first, with the row locked.
 */
export function countInPeriod(held: PeriodSpend, costCents: number) {
  const ended = hasEnded(held)
  return {
    currentPeriodSpendCents: Math.min((ended ? 0 : held.spentCents) + costCents, MAX_CENTS),
    ...(ended ? { periodResetAt: new Date(Date.now() + (PERIOD_DAYS[held.period ?? ''] ?? 30) * 86_400_000) } : {}),
  }
}
