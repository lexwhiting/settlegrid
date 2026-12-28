import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { developers } from '@/lib/db/schema'
import { onboardingNudgeStripeEmail, stripeConnectCompleteEmail } from '@/lib/email'
import { TAKE_RATE_BRACKETS } from '@/lib/pricing'
import { TIER_LIMITS } from '@/lib/tier-config'

// What we say about the minimum payout and the plans has to match what new accounts get.

const root = path.resolve(__dirname, '../../../..')
const read = (file: string) => readFileSync(path.join(root, file), 'utf-8').replace(/\s+/g, ' ')
const defaultMinimum = `$${Number(developers.payoutMinimumCents.default) / 100}`

const README = read('README.md')
const COPY: Array<[string, string]> = [
  ['README.md', README],
  ['llms.txt', read('apps/web/public/llms.txt')],
  ['docs page', read('apps/web/src/app/docs/page.tsx')],
  ['handbook', read('apps/web/src/app/learn/handbook/page.tsx')],
  ['Stripe Connect email', stripeConnectCompleteEmail('Dev').html],
  ['connect-Stripe reminder email', onboardingNudgeStripeEmail('Dev').html],
]

describe('payout and plan copy', () => {
  it.each(COPY)('%s states the default minimum payout', (_name, text) => {
    const amounts = [...text.matchAll(/minimum payout(?: is|:) (\$[\d.,]*\d)/gi)].map((match) => match[1])
    expect(amounts.length).toBeGreaterThan(0)
    expect(new Set(amounts)).toEqual(new Set([defaultMinimum]))
    expect(text).not.toMatch(/\$1(?:\.00)? minimum|(?:lowest|industry-low)[^.]{0,30}(?:minimum|industry|platform|category)/i)
  })

  it('README lists the current plans and take rates', () => {
    for (const [name, limits] of [['Free', TIER_LIMITS.free], ['Builder', TIER_LIMITS.builder], ['Scale', TIER_LIMITS.scale]] as const) {
      expect(README).toMatch(new RegExp(`\\*\\*${name}\\*\\* \\| \\$\\d+(?: forever|/mo) \\| ${limits.opsPerMonth.toLocaleString('en-US')} \\| Progressive`))
    }
    expect(README).not.toMatch(/\*\*(?:Starter|Growth)\*\* \|/)
    for (const { rate } of TAKE_RATE_BRACKETS) expect(README).toContain(`${rate * 100}% `)
  })
})
