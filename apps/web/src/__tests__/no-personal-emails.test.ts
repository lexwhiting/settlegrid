/**
 * #151 guard: application source under apps/web/src carries no personal-domain
 * email address. Recipients and allow-lists come from configuration
 * (ADMIN_EMAILS, ADMIN_EMAIL, INTERNAL_ACCOUNT_EMAILS). Tests are excluded;
 * role addresses on our own domains and example domains are not matched.
 */
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const SRC = join(__dirname, '..')
const PERSONAL = /[A-Za-z0-9._%+-]+@(?:gmail|googlemail|outlook|hotmail|live|yahoo|icloud|me|proton|protonmail|aol)\.[A-Za-z.]{2,}/g
const isTest = (p: string) => /(^|\/)__tests__\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p)

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name === 'node_modules' || name === '__tests__') continue
      out.push(...sourceFiles(p))
    } else if (/\.[cm]?[jt]sx?$/.test(name) && !isTest(p)) {
      out.push(p)
    }
  }
  return out
}

describe('no personal email addresses in application source', () => {
  it('apps/web/src (non-test) has no personal-domain address', () => {
    const hits: string[] = []
    for (const f of sourceFiles(SRC)) {
      const src = readFileSync(f, 'utf8')
      const n = src.match(PERSONAL)?.length ?? 0
      if (n) hits.push(`${relative(SRC, f)} (${n})`)
    }
    // File names and counts only: never print the addresses themselves.
    expect(hits).toEqual([])
  })

  it('the pattern catches what it should (self-check)', () => {
    expect('someone'.concat('@gmail.com').match(PERSONAL)).toHaveLength(1)
    expect('support@settlegrid.ai'.match(PERSONAL)).toBeNull()
    expect('admin@example.com'.match(PERSONAL)).toBeNull()
  })
})
