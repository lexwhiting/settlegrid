/**
 * Runs the SDK examples that the public pages show against the real SDK, with its API calls
 * answered here, and checks the price each one charges.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as sdk from '@settlegrid/mcp'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Features } from '@/components/marketing/features'
import { Hero } from '@/components/marketing/hero'
import { PlatformHowItWorks } from '@/components/marketing/platform/platform-how-it-works'
import { SDK_EXAMPLE } from '@/components/marketing/sdk-example'

const read = (path: string) => readFileSync(join(__dirname, '../..', path), 'utf8')
const blog = read('src/lib/blog-posts.ts')
const llmsFull = read('public/llms-full.txt')

/** Runs an example as a reader would, calls the function it creates, and returns the prices it charged. */
async function pricesCharged(example: string, billed: string): Promise<number[]> {
  const charged: number[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (url.endsWith('/validate-key')) {
      return Response.json({ valid: true, consumerId: 'c', toolId: 't', keyId: 'k', balanceCents: 1000 })
    }
    if (url.endsWith('/sdk/meter')) charged.push(body.costCents)
    return Response.json({ success: true, remainingBalanceCents: 0, costCents: body.costCents })
  })
  const code = example.replace(/import (\{[^}]*\}) from '@settlegrid\/mcp'/g, 'const $1 = sdk')
  const handler = async () => 'result'
  const names = ['myFunction', 'yourHandler', 'myHandler', 'mySearchHandler', 'myAnalyzeHandler']
  const setup = example.includes('import {') ? '' : 'const { settlegrid } = sdk\n'
  const tool = new Function('sdk', ...names, `${setup}${code}\nreturn ${billed}`)(sdk, ...names.map(() => handler))
  expect(await tool({}, { headers: { 'x-api-key': 'sg_test_example' } })).toBe('result')
  return charged
}

// The components are compiled to `React.createElement` here.
beforeEach(() => vi.stubGlobal('React', React))
afterEach(() => vi.unstubAllGlobals())

describe('SDK examples on the public pages', () => {
  it('runs the marketing example, which charges the price it sets', async () => {
    expect(await pricesCharged(SDK_EXAMPLE, 'tool')).toEqual([5])
  })

  it.each([
    ['the homepage hero', Hero],
    ['the homepage steps', Features],
    ['/platform', PlatformHowItWorks],
  ])('shows that example on %s', (_name, Section) => {
    const text = renderToStaticMarkup(React.createElement(Section)).replace(/<[^>]*>/g, '').replaceAll('&#x27;', "'")
    expect(text).toContain(SDK_EXAMPLE)
  })

  it('runs the examples in the blog posts', async () => {
    const examples = [...blog.matchAll(/`(const sg = [^`]*)`\\n`(const billed = [^`]*)`/g)]
    expect(examples).toHaveLength(3)
    for (const [, init, wrap] of examples) expect(await pricesCharged(`${init}\n${wrap}`, 'billed')).toEqual([5])
  })

  it.each([
    ['billedHandler', 5],
    ['billedSearch', 5],
    ['billedAnalyze', 10],
  ])('runs the llms-full.txt reference: %s', async (billed, cents) => {
    const blocks = [...llmsFull.matchAll(/```typescript\n([\s\S]*?)```/g)].map(([, code]) => code)
    const example = [blocks.find((b) => b.includes('settlegrid.init(')), blocks.find((b) => b.includes(' = sg.wrap(myHandler)'))]
    expect(await pricesCharged(example.join('\n'), billed)).toEqual([cents])
  })

  it.each([
    ['blog-posts.ts', blog],
    ['llms-full.txt', llmsFull],
  ])('sets no price in sg.wrap(), where the SDK does not read it: %s', (_name, text) => {
    expect(text).not.toMatch(/sg\.wrap\([^()]*costCents/)
  })
})
