/**
 * General credit (credit packs, referral and academic grants) on the SDK path.
 *
 * The proxy accepts a buyer's general credit when the credit held for the tool
 * can't cover a call. These helpers give the SDK routes the same rule.
 *
 * One difference needs a guard. The proxy prices a call from the tool's stored
 * pricing, but on the SDK path the tool's own code reports the cost. Credit held
 * for a tool can only ever be spent on that tool; general credit can be spent
 * anywhere, so a single call may take at most the tool's published price.
 */
import { and, eq, sql } from 'drizzle-orm'
import type { db } from '@/lib/db'
import { consumers, consumerToolBalances } from '@/lib/db/schema'

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

const cents = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0

/**
 * The highest fixed price per call in a tool's stored pricing: its default, a
 * method's price, or the success price of outcome pricing. 0 when there is none,
 * which leaves general credit unusable for the tool. For per-unit pricing this
 * is the price of one unit, the amount the proxy charges for a call.
 */
export function publishedCallPriceCents(pricingConfig: unknown): number {
  if (!pricingConfig || typeof pricingConfig !== 'object') return 0
  const config = pricingConfig as {
    model?: unknown
    defaultCostCents?: unknown
    methods?: Record<string, { costCents?: unknown } | null> | null
    outcomeConfig?: { successCostCents?: unknown } | null
  }
  return Math.max(
    cents(config.defaultCostCents),
    config.model === 'outcome' ? cents(config.outcomeConfig?.successCostCents) : 0,
    ...Object.values(config.methods ?? {}).map((method) => cents(method?.costCents)),
  )
}

/**
 * The most one call to this tool can cost the buyer. A call is paid from one
 * source, never split, so this is the larger of the two and not their sum. The
 * SDK compares it with a call's cost before running the tool.
 */
export function spendablePerCallCents(params: {
  toolBalanceCents: number
  generalBalanceCents: number
  pricingConfig: unknown
}): number {
  return Math.max(
    params.toolBalanceCents,
    Math.min(params.generalBalanceCents, publishedCallPriceCents(params.pricingConfig)),
  )
}

/**
 * Take `costCents` from the buyer's general credit. Returns the balance left, or
 * null when nothing was taken: the cost is above the tool's published price, or
 * the balance is too low. A spending limit set on the tool counts this spend too.
 */
export async function spendGeneralCredit(
  tx: Tx,
  params: { consumerId: string; toolId: string; costCents: number; pricingConfig: unknown },
): Promise<number | null> {
  const { consumerId, toolId, costCents, pricingConfig } = params
  if (costCents > publishedCallPriceCents(pricingConfig)) return null

  const [left] = await tx
    .update(consumers)
    .set({ globalBalanceCents: sql`${consumers.globalBalanceCents} - ${costCents}` })
    .where(and(eq(consumers.id, consumerId), sql`${consumers.globalBalanceCents} >= ${costCents}`))
    .returning({ globalBalanceCents: consumers.globalBalanceCents })
  if (!left) return null

  await tx
    .update(consumerToolBalances)
    .set({
      currentPeriodSpendCents: sql`${consumerToolBalances.currentPeriodSpendCents} + ${costCents}`,
    })
    .where(
      and(eq(consumerToolBalances.consumerId, consumerId), eq(consumerToolBalances.toolId, toolId)),
    )

  return left.globalBalanceCents
}
