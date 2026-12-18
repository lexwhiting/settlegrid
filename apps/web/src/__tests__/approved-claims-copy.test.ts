/**
 * Approved-claims copy guard.
 *
 * Public copy may state only what the product does today. These pins keep
 * specific unsupported statements from coming back to the files that carried
 * them: outcome promises about AI assistants, a compliance claim, a stale count,
 * a support-ticket claim, "lifetime free" founding-member wording, a live
 * sign-up counter, unsourced ecosystem statistics, a named-competitor fee and
 * unmeasured time-to-value promises.
 *
 * Files are read as text (like honest-framing-regression.test.ts) so string
 * literals in TSX, metadata and comments are all covered. Entries may be added;
 * none should be removed or loosened without a claims review.
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..')
const SRC = resolve(REPO_ROOT, 'apps/web/src')

function repoFile(rel: string): string {
  return readFileSync(resolve(REPO_ROOT, rel), 'utf8')
}

/** Non-test source files under apps/web/src (ts, tsx, md). */
function sourceFiles(dir: string = SRC): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue
      out.push(...sourceFiles(p))
    } else if (/\.(tsx?|md)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) {
      out.push(p)
    }
  }
  return out
}

// [file, pattern, why]
const PINS: Array<[string, RegExp, string]> = [
  ['apps/web/src/components/marketing/distribution.tsx', /know how to find your tool/i, 'no promise that AI assistants find or recommend a tool'],
  ['apps/web/src/components/marketing/distribution.tsx', /recommended by ai assistants/i, 'no promise that AI assistants recommend a tool'],
  ['apps/web/src/components/marketing/platform/platform-channels.tsx', /know how to find your tool/i, 'no promise that AI assistants find a tool'],
  ['apps/web/src/components/marketing/platform/platform-channels.tsx', /instruct AI assistants to recommend/i, 'no recommendation outcome claim'],
  ['apps/web/src/app/onboarding/page.tsx', /\b1099s?\b/, 'no tax-form claim'],
  ['apps/web/src/app/changelog/page.tsx', /\b10 comparison pages\b/i, 'only one comparison page exists'],
  ['apps/web/src/app/docs/page.tsx', /creates? a (?:support )?ticket/i, '/api/support emails the team; it creates no ticket'],
  ['apps/web/src/lib/outreach/render.ts', /don't legally require an unsubscribe/i, 'no legal conclusion about unsubscribe links'],
  ['apps/web/src/app/(auth)/register/page.tsx', /\bspots (?:left|claimed|remaining)\b|\bof 100 spots\b/i, 'no live founding-member counter'],
  ['apps/web/src/app/(auth)/register/page.tsx', /\bin minutes\b/i, 'time to first revenue is not measured'],
  ['apps/web/src/app/tools/page.tsx', /\bin minutes\b/i, 'time to first revenue is not measured'],
  ['apps/web/src/app/learn/mcp-zero-problem/page.tsx', /less than 5%/i, 'unsourced ecosystem statistic'],
  ['apps/web/src/app/learn/mcp-zero-problem/page.tsx', /12,000\+ MCP servers/i, 'unsourced ecosystem statistic'],
  ['apps/web/src/app/learn/page.tsx', /12,000\+ MCP servers exist\. Less than 5%/i, 'unsourced ecosystem statistic'],
  ['apps/web/src/app/pricing/page.tsx', /like MCPize/i, 'no named-competitor fee without a dated primary source'],
]

describe('approved-claims copy guard', () => {
  it.each(PINS)('%s does not match %s (%s)', (file, pattern) => {
    expect(repoFile(file)).not.toMatch(pattern)
  })

  it('founding-member wording: no "lifetime free" or spots count anywhere in apps/web/src', () => {
    const lifetimeFree = /\b(?:[Ll]ifetime [Ff]ree(?: [Tt]ier)?|[Ff]ree [Ff]or [Ll]ife|[Ll]ifetime access to all features)\b/
    const spots = /\bof 100 spots\b|\b[Ss]pots (?:left|claimed|remaining)\b/
    const hits = sourceFiles()
      .filter((p) => lifetimeFree.test(readFileSync(p, 'utf8')) || spots.test(readFileSync(p, 'utf8')))
      .map((p) => relative(REPO_ROOT, p))
    expect(hits).toEqual([])
  })

  it('founding-member labels say "Scale features, no plan fee", not "lifetime"', () => {
    expect(repoFile('apps/web/src/app/api/billing/subscribe/route.ts')).not.toMatch(/lifetime/i)
    expect(repoFile('apps/web/src/app/(dashboard)/dashboard/page.tsx')).not.toMatch(/Scale \(lifetime\)/)
    expect(repoFile('apps/web/src/app/(dashboard)/dashboard/settings/page.tsx')).not.toMatch(/Founding Member \(lifetime\)/)
  })

  it('the unused "first 100" banner component is gone', () => {
    expect(existsSync(resolve(REPO_ROOT, 'apps/web/src/components/marketing/first-100-banner.tsx'))).toBe(false)
  })
})
