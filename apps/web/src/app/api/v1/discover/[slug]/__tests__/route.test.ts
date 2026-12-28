/**
 * GET /api/v1/discover/:slug — the quick start is code that calls the tool: through the proxy
 * when the tool uses it, or else at an address that the buyer has to fill in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const { mockDb } = vi.hoisted(() => {
  const mockDb = {
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn(),
  }
  return { mockDb }
})

vi.mock('@/lib/db', () => ({ db: mockDb }))
vi.mock('@/lib/marketplace-visibility', () => ({ excludeInternalTestToolsSql: vi.fn() }))
vi.mock('@/lib/rate-limit', () => ({
  apiLimiter: {},
  checkRateLimit: vi.fn().mockResolvedValue({ success: true, limit: 100, remaining: 99, reset: 0 }),
  getClientIp: () => '203.0.113.5',
}))

import { GET } from '../route'

const UPSTREAM = 'https://upstream.example.com/private'

async function quickStart(proxyEndpoint: string | null) {
  mockDb.limit
    .mockResolvedValueOnce([{ name: 'Weather', slug: 'weather', developerSlug: 'ada', proxyEndpoint }])
    .mockResolvedValue([])
  const res = await GET(new NextRequest('http://localhost/api/v1/discover/weather'), {
    params: Promise.resolve({ slug: 'weather' }),
  })
  expect(res.status).toBe(200)
  const text = await res.text()
  expect(text).not.toContain(UPSTREAM)
  return JSON.parse(text).tool.quickStart as { install: null; usage: string }
}

/** Runs the sample as the body of an async function, and returns its result and the request it sent. */
async function run(usage: string) {
  const fetchMock = vi.fn().mockResolvedValue(new Response('sunny'))
  vi.stubGlobal('fetch', fetchMock)
  const AsyncFunction = (async () => {}).constructor as FunctionConstructor
  const result = await new AsyncFunction(`${usage}\nreturn result`)()
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const [url, init] = fetchMock.mock.calls[0]
  return { result, url, init }
}

beforeEach(() => {
  mockDb.limit.mockReset()
})
afterEach(() => vi.unstubAllGlobals())

describe('GET /api/v1/discover/:slug quick start', () => {
  it('calls a proxied tool through the proxy, with the key in a header', async () => {
    const { install, usage } = await quickStart(UPSTREAM)
    expect(install).toBeNull()
    const { result, url, init } = await run(usage)
    expect(result).toBe('sunny')
    expect(url).toBe('https://settlegrid.ai/api/proxy/weather')
    expect(init).toMatchObject({ method: 'POST', headers: { 'x-api-key': 'YOUR_KEY' } })
  })

  it('says to fill in the address of a tool that its developer serves', async () => {
    const { usage } = await quickStart(null)
    expect(usage).toContain("// Replace the URL with the address of the developer's own server.")
    // A reserved name: the key goes nowhere if the sample is run as it is.
    expect(new URL((await run(usage)).url).hostname).toBe('tool-server.example')
  })
})
