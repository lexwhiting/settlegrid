import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { isInternalEmail, internalAccountsConfigured, InternalAccountsNotConfiguredError } from '../internal-accounts'

// Personal-domain internal accounts are configuration (INTERNAL_ACCOUNT_EMAILS),
// not source. These fixtures stand in for the real list.
const LISTED = ['seed-fixture@gmail.com', 'founder-fixture@gmail.com', 'admin-fixture@gmail.com']

beforeEach(() => {
  vi.stubEnv('INTERNAL_ACCOUNT_EMAILS', LISTED.join(', '))
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('isInternalEmail', () => {
  it('matches listed addresses and internal org domains', () => {
    expect(isInternalEmail('founder-fixture@gmail.com')).toBe(true)
    expect(isInternalEmail('Support@SettleGrid.ai')).toBe(true)
    expect(isInternalEmail('someone@alerterra.com')).toBe(true)
  })

  it("treats Gmail '+' aliases of a listed address as internal", () => {
    expect(isInternalEmail('seed-fixture+smoke@gmail.com')).toBe(true)
    expect(isInternalEmail('Founder-Fixture+e2e@Gmail.com')).toBe(true)
  })

  it('does not widen to other addresses', () => {
    expect(isInternalEmail('other-fixture@gmail.com')).toBe(false)
    expect(isInternalEmail('founder-fixture+sgdev@example.com')).toBe(false)
    expect(isInternalEmail('founder-fixture@gmail.com.evil.test')).toBe(false)
    expect(isInternalEmail('xfounder-fixture@gmail.com')).toBe(false)
    // Gmail '+' parsing boundaries: an unlisted base with an alias, and a leading '+'.
    expect(isInternalEmail('founder-fixturex+sgdev@gmail.com')).toBe(false)
    expect(isInternalEmail('+founder-fixture@gmail.com')).toBe(false)
    expect(isInternalEmail('someone@settlegrid.com')).toBe(false)
    expect(isInternalEmail(null)).toBe(false)
  })

  it('reads the configured list: case-insensitive, comma or whitespace separated', () => {
    vi.stubEnv('INTERNAL_ACCOUNT_EMAILS', ' A@gmail.com\nb@gmail.com,c@gmail.com ')
    expect(isInternalEmail('a@gmail.com')).toBe(true)
    expect(isInternalEmail('B@GMAIL.COM')).toBe(true)
    expect(isInternalEmail('c@gmail.com')).toBe(true)
    expect(isInternalEmail('founder-fixture@gmail.com')).toBe(false)
  })

  it('fails closed when INTERNAL_ACCOUNT_EMAILS is unset, empty or whitespace-only', () => {
    for (const value of ['', '   ', ' , \n ']) {
      vi.stubEnv('INTERNAL_ACCOUNT_EMAILS', value)
      expect(internalAccountsConfigured()).toBe(false)
      // Never silently classify: even the domain rule and null input throw.
      expect(() => isInternalEmail('founder-fixture@gmail.com')).toThrow(InternalAccountsNotConfiguredError)
      expect(() => isInternalEmail('ops@settlegrid.ai')).toThrow(InternalAccountsNotConfiguredError)
      expect(() => isInternalEmail(null)).toThrow(InternalAccountsNotConfiguredError)
    }
    vi.stubEnv('INTERNAL_ACCOUNT_EMAILS', undefined as unknown as string)
    expect(internalAccountsConfigured()).toBe(false)
    expect(() => isInternalEmail('someone@example.com')).toThrow(InternalAccountsNotConfiguredError)
  })

  it('reports configured once the list is set', () => {
    expect(internalAccountsConfigured()).toBe(true)
  })

  it('the system principal stays internal by exact address, never by its domain', () => {
    expect(isInternalEmail('system@settlegrid.com')).toBe(true)
    expect(isInternalEmail('SYSTEM@settlegrid.com')).toBe(true)
    expect(isInternalEmail('attacker@settlegrid.com')).toBe(false)
  })
})
