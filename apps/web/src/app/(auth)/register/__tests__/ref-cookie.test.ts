/**
 * The sg_ref referral cookie must survive the cross-site navigation back to
 * /auth/callback (OAuth consent click, email-confirmation link). Browsers
 * withhold SameSite=Strict cookies there, so the cookie is SameSite=Lax.
 * Read as text: a Next.js page file cannot export a helper to import here.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = readFileSync(join(__dirname, '..', 'page.tsx'), 'utf8')

function refCookieFlags(): string[] {
  const m = src.match(/const cookieFlags = \[([^\]]*)\]/)
  expect(m, 'cookieFlags array for the sg_ref cookie').not.toBeNull()
  return [...m![1].matchAll(/'([^']*)'/g)].map((x) => x[1])
}

describe('register page sg_ref referral cookie', () => {
  it('is SameSite=Lax so it reaches /auth/callback after a cross-site redirect', () => {
    const flags = refCookieFlags()
    expect(flags).toContain('SameSite=Lax')
    expect(flags.some((f) => /samesite=(strict|none)/i.test(f))).toBe(false)
  })

  it('keeps path=/ and a 1-hour max-age', () => {
    const flags = refCookieFlags()
    expect(flags).toContain('path=/')
    expect(flags).toContain('max-age=3600')
  })

  it('adds Secure on https', () => {
    expect(src).toMatch(/window\.location\.protocol === 'https:'\)\s*\{\s*cookieFlags\.push\('Secure'\)/)
  })

  it('writes the cookie as sg_ref with those flags', () => {
    expect(src).toContain("document.cookie = `sg_ref=${ref}; ${cookieFlags.join('; ')}`")
    expect(src).not.toMatch(/sg_ref[^\n]*SameSite=Strict/)
  })
})
