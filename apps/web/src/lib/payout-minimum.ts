/** The minimum payout a developer can choose. The payout-settings API accepts the same range. */
export const PAYOUT_MINIMUM_DOLLARS = { min: 1, max: 500 } as const

/** The typed dollar amount in cents, or null when it is not a number in the range. */
export function payoutMinimumToCents(input: string): number | null {
  const dollars = parseFloat(input)
  if (Number.isNaN(dollars) || dollars < PAYOUT_MINIMUM_DOLLARS.min || dollars > PAYOUT_MINIMUM_DOLLARS.max) return null
  return Math.round(dollars * 100)
}
