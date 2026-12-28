/**
 * What one call costs: the price given to sg.wrap(), and the method that
 * settlegridMiddleware() takes from the request path. Both run through the real
 * middleware; only the HTTP calls to SettleGrid are answered here. The amounts
 * that reach the database are tested in the web app, with this SDK:
 * apps/web/src/app/api/__tests__/sdk-general-credit.integration.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { settlegrid, settlegridMiddleware, BudgetExceededError, InsufficientCreditsError } from '../index'
import type { WrapOptions } from '../index'

const headers = { 'x-api-key': 'sg_live_call_pricing' }
const methods = { search: { costCents: 2 }, analyze: { costCents: 20 }, 'deep dive': { costCents: 40 } }
const charges: { method: string; costCents: number }[] = []

beforeEach(() => {
  charges.length = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/validate-key')) {
      return Response.json({ valid: true, consumerId: 'c', toolId: 't', keyId: 'k', balanceCents: 100 })
    }
    if (!url.endsWith('/meter')) return Response.json({})
    const { method, costCents } = JSON.parse(String(init.body))
    charges.push({ method, costCents })
    return Response.json({ success: true, invocationId: 'i', costCents, remainingBalanceCents: 100 - costCents })
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('sg.wrap() with costCents', () => {
  const legacy = { defaultCostCents: 5, methods }
  const perToken = { model: 'per-token' as const, defaultCostCents: 5, methods }
  // 7 units cost 5 x 1 + 2 x 2 = 9 cents.
  const tiers = [{ upTo: 5, costCents: 1 }, { upTo: 100, costCents: 2 }]
  const tiered = { model: 'tiered' as const, defaultCostCents: 5, methods, tiers }

  it.each<[string, Parameters<typeof settlegrid.init>[0]['pricing'], WrapOptions, number]>([
    ['replaces the default price', legacy, { costCents: 50 }, 50],
    ['replaces the price of its method', legacy, { method: 'search', costCents: 50 }, 50],
    ['0 is a free call', legacy, { method: 'search', costCents: 0 }, 0],
    ['is the price of one unit when the pricing is per unit', perToken, { costCents: 3, units: 7 }, 21],
    ['replaces the success price of outcome pricing', {
      model: 'outcome',
      defaultCostCents: 0,
      outcomeConfig: { successCostCents: 9, failureCostCents: 0, successCondition: 'ok' },
    }, { costCents: 4 }, 4],
    ['replaces the tiers, as the price of one unit', tiered, { costCents: 3, units: 7 }, 21],
    ['replaces the tiers for a method with its own price', tiered, { method: 'search', costCents: 3, units: 7 }, 21],
    ['replaces the tiers when no units are given', tiered, { costCents: 3 }, 3],
    ['0 is a free call whatever the tiers', tiered, { costCents: 0, units: 7 }, 0],
    ['without it the tiers apply', tiered, { units: 7 }, 9],
  ])('%s', async (_name, pricing, options, expected) => {
    const call = settlegrid.init({ toolSlug: 'demo', pricing }).wrap(async () => 'result', options)
    expect(await call({}, { headers })).toBe('result')
    expect(charges).toEqual([{ method: options.method ?? 'default', costCents: expected }])
  })

  it('prices only the function it was given to', async () => {
    const sg = settlegrid.init({ toolSlug: 'demo', pricing: legacy })
    await sg.wrap(async () => 1, { method: 'search', costCents: 50 })({}, { headers })
    await sg.wrap(async () => 1, { method: 'search' })({}, { headers })
    expect(charges.map((c) => c.costCents)).toEqual([50, 2])
  })

  it.each<[string, number, Record<string, unknown>, unknown]>([
    ['credit', 101, {}, InsufficientCreditsError],
    ['budget cap', 50, { 'settlegrid-max-cost-cents': 49 }, BudgetExceededError],
  ])('refuses the call before it runs when the price is over the %s', async (_name, costCents, metadata, error) => {
    const tool = vi.fn(async () => 'result')
    const call = settlegrid.init({ toolSlug: 'demo', pricing: legacy }).wrap(tool, { costCents })
    await expect(call({}, { headers, metadata })).rejects.toBeInstanceOf(error)
    expect(tool).not.toHaveBeenCalled()
    expect(charges).toEqual([])
  })

  it.each<[string, number, Record<string, unknown>, unknown]>([
    ['credit', 15, {}, InsufficientCreditsError],
    ['budget cap', 3, { 'settlegrid-max-cost-cents': 20 }, BudgetExceededError],
  ])('tiered: refuses the call before it runs when the price is over the %s', async (_name, costCents, metadata, error) => {
    const tool = vi.fn(async () => 'result')
    const call = settlegrid.init({ toolSlug: 'demo', pricing: tiered }).wrap(tool, { costCents, units: 7 })
    await expect(call({}, { headers, metadata })).rejects.toBeInstanceOf(error)
    expect(tool).not.toHaveBeenCalled()
    expect(charges).toEqual([])
  })

  it('tiered: a price of 0 passes a budget cap that the tiers would not', async () => {
    const call = settlegrid.init({ toolSlug: 'demo', pricing: tiered }).wrap(async () => 'result', { costCents: 0, units: 7 })
    expect(await call({}, { headers, metadata: { 'settlegrid-max-cost-cents': 0 } })).toBe('result')
    expect(charges).toEqual([{ method: 'default', costCents: 0 }])
  })

  it.each([-1, 2.5, NaN, Infinity, '5', null])('throws at wrap time for %s', (costCents) => {
    const sg = settlegrid.init({ toolSlug: 'demo', pricing: legacy })
    expect(() => sg.wrap(async () => 1, { costCents: costCents as number })).toThrow('whole number of cents')
  })
})

describe('settlegridMiddleware() without a named method', () => {
  const run = settlegridMiddleware({ toolSlug: 'demo', pricing: { defaultCostCents: 1, methods } })
  const send = (path: string, method?: string) =>
    run(new Request(`https://tool.example${path}`, { headers }), () => new Response('result'), method)

  it.each([
    ['/api/analyze', 'analyze', 20],
    ['/api/analyze/', 'analyze', 20],
    ['/api/ANALYZE', 'analyze', 20],
    ['/api/Analyze//?q=1', 'analyze', 20],
    ['/api/%61nalyze', 'analyze', 20],
    ['/api/deep%20dive', 'deep dive', 40],
    ['/api/other', 'other', 1],
    ['/api/Other/', 'Other', 1],
    ['/api/%E0%A4%A', '%E0%A4%A', 1],
    ['/', 'default', 1],
  ])('%s is charged as %s', async (path, method, costCents) => {
    expect((await send(path)).status).toBe(200)
    expect(charges).toEqual([{ method, costCents }])
  })

  it('prefers an exact match when two methods differ only in case', async () => {
    const both = settlegridMiddleware({
      toolSlug: 'demo',
      pricing: { defaultCostCents: 1, methods: { search: { costCents: 2 }, Search: { costCents: 3 } } },
    })
    await both(new Request('https://tool.example/Search', { headers }), () => new Response('result'))
    expect(charges).toEqual([{ method: 'Search', costCents: 3 }])
  })

  it('uses a named method as given', async () => {
    await send('/api/search', 'analyze')
    expect(charges).toEqual([{ method: 'analyze', costCents: 20 }])
  })
})
