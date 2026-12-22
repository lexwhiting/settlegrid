/**
 * The SDK README is the npm package page. Pin its claims to what the SDK does
 * (fleet policy/approved-claims.yaml, SDK-BILLING, REV-SHARE and F-LATENCY):
 * - integration is two lines, settlegrid.init() and sg.wrap(), not one;
 * - revenue share is 95–100% before Stripe fees, set by revenue and not by plan;
 * - no numeric latency claims, and no unmeasured speed claim for metering.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const readme = readFileSync(join(__dirname, '..', '..', 'README.md'), 'utf8')

describe('@settlegrid/mcp README claims', () => {
  it('describes the integration as two lines: settlegrid.init() and sg.wrap()', () => {
    expect(readme).toMatch(/two lines of code: `settlegrid\.init\(\)` and `sg\.wrap\(\)`/)
    expect(readme).not.toMatch(/\b(one|1|single) line of code\b/i)
  })

  it('the quick start shows exactly those two calls', () => {
    const quickStart = readme.split('## Quick Start')[1]?.split('\n## ')[0] ?? ''
    expect(quickStart).toContain('settlegrid.init(')
    expect(quickStart).toContain('sg.wrap(')
  })

  it('states the setup needed before the first billed call', () => {
    expect(readme).toMatch(/register the tool with the same `toolSlug`/)
    expect(readme).toMatch(/connect Stripe to receive payouts/)
  })

  it('makes no numeric latency claim', () => {
    expect(readme).not.toMatch(/\b\d+(?:\.\d+)?\s?(?:ms|milliseconds)\b|sub-?millisecond/i)
    expect(readme).not.toMatch(/\bfast metering\b/i)
  })

  it('states the revenue share as published, with no fee-free claim', () => {
    expect(readme).toContain('Developers keep 95–100% of tool revenue (before Stripe processing fees)')
    expect(readme).not.toMatch(/\b0% fees?\b|\bno fees\b|keeps? 100% of/i)
  })
})
