/**
 * The comment at the top of each downloadable template: the fee is the one in lib/pricing, and
 * the setup step names the environment variables that the template's code reads.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getProgressiveTakeDescription } from '@/lib/pricing'

const DIR = join(__dirname, '../../public/templates')
const TEMPLATES = readdirSync(DIR).filter((name) => name.endsWith('.txt'))

/** The comment at the top as one line of text, and the code below it. */
function read(name: string) {
  const [, comment, code] = readFileSync(join(DIR, name), 'utf8').match(/\/\*\*([\s\S]*?)\*\/([\s\S]*)/) ?? []
  return { comment: comment.replace(/\n \*/g, ' ').replace(/\s+/g, ' '), code }
}

describe('downloadable templates', () => {
  it('finds the templates', () => {
    expect(TEMPLATES).toHaveLength(17)
  })

  it.each(TEMPLATES)('%s states the fee that SettleGrid takes', (name) => {
    const { comment } = read(name)
    expect(comment).toContain(getProgressiveTakeDescription().replace('Progressive: ', 'SettleGrid fee (progressive): '))
    expect(comment).not.toMatch(/you keep|settlegrid tier|95% on/i)
  })

  it.each(TEMPLATES.filter((name) => name.startsWith('rest-')))('%s says how callers pay', (name) => {
    // settlegridMiddleware() takes a SettleGrid API key and does not detect payment protocols.
    const { comment } = read(name)
    expect(comment).toContain('Callers pay with a SettleGrid API key.')
    expect(comment).not.toMatch(/\d+ (\w+ )?protocols|protocol detection/i)
  })

  it.each(TEMPLATES)('%s names the environment variables that it needs, and no others', (name) => {
    const { comment, code } = read(name)
    const step = comment.match(/2\. Set (.*?) in your env/)?.[1] ?? ''
    // A variable with a default, such as PORT, does not have to be set.
    const needed = [...code.matchAll(/process\.env\.([A-Z_]+)(?![A-Z_]| \?\?)/g)].map((match) => match[1])
    expect((step.match(/[A-Z]+(?:_[A-Z]+)+/g) ?? []).sort()).toEqual([...new Set(needed)].sort())
  })
})
