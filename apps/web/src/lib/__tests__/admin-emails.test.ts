/**
 * Admin allow-list from configuration (#151). Fails closed: no configured
 * list means no admin. Matching is case-insensitive and trims whitespace.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { getAdminEmails, isAdminEmail } from '@/lib/admin-emails'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('getAdminEmails', () => {
  it('parses a comma- or whitespace-separated list, lowercased and de-duplicated', () => {
    vi.stubEnv('ADMIN_EMAILS', ' Admin@Example.com, ops@example.com\nadmin@example.com ')
    expect(getAdminEmails()).toEqual(['admin@example.com', 'ops@example.com'])
  })

  it('returns an empty list when unset, empty or whitespace-only', () => {
    vi.stubEnv('ADMIN_EMAILS', '')
    expect(getAdminEmails()).toEqual([])
    vi.stubEnv('ADMIN_EMAILS', '  , \n ')
    expect(getAdminEmails()).toEqual([])
    vi.stubEnv('ADMIN_EMAILS', undefined as unknown as string)
    expect(getAdminEmails()).toEqual([])
  })

  it('ignores entries that are not addresses', () => {
    vi.stubEnv('ADMIN_EMAILS', 'admin, admin@example.com')
    expect(getAdminEmails()).toEqual(['admin@example.com'])
  })
})

describe('isAdminEmail', () => {
  it('matches a configured address case-insensitively', () => {
    vi.stubEnv('ADMIN_EMAILS', 'admin@example.com')
    expect(isAdminEmail('admin@example.com')).toBe(true)
    expect(isAdminEmail(' ADMIN@example.com ')).toBe(true)
  })

  it('rejects other addresses, empty and missing values', () => {
    vi.stubEnv('ADMIN_EMAILS', 'admin@example.com')
    expect(isAdminEmail('someone@example.com')).toBe(false)
    expect(isAdminEmail('admin@example.com.evil.test')).toBe(false)
    expect(isAdminEmail('')).toBe(false)
    expect(isAdminEmail(null)).toBe(false)
    expect(isAdminEmail(undefined)).toBe(false)
  })

  it('fails closed: nobody is admin when the list is not configured', () => {
    vi.stubEnv('ADMIN_EMAILS', '')
    expect(isAdminEmail('admin@example.com')).toBe(false)
  })
})
