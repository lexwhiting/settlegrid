/**
 * Public copy must describe billing as it works since SDK 0.4.0: the balance is in PostgreSQL,
 * and the SDK waits for the charge before it returns the result. These phrases described the
 * earlier design (a Redis balance, usage sent after the reply), or promised more than the
 * credit check can do, and must not come back.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'

const ROOT = path.resolve(process.cwd(), '../..')
const DIRS = ['apps/web/src/app', 'apps/web/src/components', 'apps/web/src/lib/blog-bodies', 'apps/web/src/lib/academy-bodies']
const FILES = [
  'README.md',
  'packages/mcp/README.md',
  'apps/web/src/app/api/chat/route.ts',
  ...['blog-posts', 'howto-guides', 'integration-guides', 'solutions'].map((name) => `apps/web/src/lib/${name}.ts`),
]

const RETIRED: [string, RegExp][] = [
  ['a Redis balance', /redis (?:balance|lookup|metering|hot path|operations)|\bdecrby\b|metering \(redis/i],
  ['usage sent after the reply', /meter(?:s|ed|ing)?\b[^.;]{0,40}\b(?:asynchronous|fire-and-forget|non-blocking)/i],
  ['usage sent after the reply', /\basynchronous(?:ly)?\b[^.;]{0,20}\bmeter|(?:records? usage|database writeback) asynchronously|async database writeback/i],
  ['batched charges', /batch(?:es)? metering/i],
  ['debug mode as the way to wait for a charge', /\bsync(?:hronous)? metering|metering is synchronous/i],
  // The SDK's balance is cached, so a call can run before its charge is refused.
  ['a promise that a call without credit never runs', /\bhard gate\b|handler never runs|before your handler (?:function body ever executes|runs, so you incur no)|(?:any|no) compute cost for blocked calls/i],
  ['a promise that every call is charged', /\b(?:it|sdk) charges (?:each|every) call|\b(?:every|each|all)\b[^.;:]{0,20}\b(?:calls?|invocations?|requests?)\b[^.;:]{0,50}\b(?:is|are)\b[^.;:]{0,40}\b(?:billed|charged)\b/i],
  ['a promise that every call is charged', /\bmeters every (?:call|invocation)|\bcharged as (?:they|it) completes?\b|\beach successful (?:tool )?call deducts/i],
  ['a promise about unpaid work or budgets', /budget-enforced|(?:cannot|can\\?'t|never) overspend|never eat costs|budget limits on api keys/i],
  ['a latency number', /overhead is under \d+ ?ms|sub-\d+ ?ms/i],
]

const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8').replace(/\s+/g, ' ')
const retiredIn = (text: string) => RETIRED.filter(([, phrase]) => phrase.test(text)).map(([name]) => name)

const surfaces = [
  ...FILES,
  ...DIRS.flatMap((dir) =>
    readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' })
      .filter((name) => /\.(tsx|md)$/.test(name) && !/\.test\.tsx$/.test(name))
      .map((name) => `${dir}/${name}`),
  ),
]

describe('public copy describes the current billing', () => {
  it('reads the pages, components, guides and posts', () => {
    expect(surfaces.length).toBeGreaterThan(150)
    for (const file of ['docs/page.tsx', 'faq/page.tsx', 'learn/protocols/[slug]/page.tsx']) {
      expect(surfaces).toContain(`apps/web/src/app/${file}`)
    }
  })

  it('does not use the wording of the earlier design', () => {
    const found = surfaces.flatMap((file) => retiredIn(read(file)).map((name) => `${file}: ${name}`))
    expect(found).toEqual([])
  })

  it.each([
    'all with a single Redis balance check on the hot path',
    'Usage is metered asynchronously (fire-and-forget)',
    'fires metering requests asynchronously',
    'the middleware fires an asynchronous metering event',
    'The metering is non-blocking',
    'Records usage asynchronously',
    'the SDK batches metering events',
    'Synchronous metering — easier to test',
    'Typical overhead is under 10ms',
    'it surfaces the error, and your handler never runs',
    'so you do not incur any compute cost for blocked calls',
    'it charges each call before it returns',
    'Every call is metered, billed, and budget-enforced against the buyer&apos;s credit balance.',
    'Every call is metered and billed.',
    'each successful call is now metered and billed',
    'every tool call is validated, charged, and recorded',
    'calls are checked against the balance and charged as they complete',
    'All tool invocations through the SettleGrid proxy are metered and billed automatically',
    'SettleGrid meters every invocation as it completes',
    "Each successful tool call deducts credits from the consumer's balance",
    'ensuring agents cannot overspend even under concurrent request load',
    'so you never eat costs from runaway prompts',
    'Consumers can set hard budget limits on API keys',
  ])('recognises "%s"', (phrase) => {
    expect(retiredIn(phrase)).not.toEqual([])
  })
})
