/**
 * GET /api/v1/discover/:slug (pglite) — the quick start is code that calls the tool: through the
 * proxy when the tool's row has a proxy endpoint, or else at an address that the buyer fills in.
 *
 * The schema is a test-only CREATE TABLE bootstrap (no drizzle-kit, no migrations).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'
import * as schema from '@/lib/db/schema'

const holder = vi.hoisted(() => ({ db: null as unknown }))

vi.mock('@/lib/db', () => ({ get db() { return holder.db } }))
vi.mock('@/lib/rate-limit', () => ({
  apiLimiter: {},
  checkRateLimit: vi.fn().mockResolvedValue({ success: true, limit: 100, remaining: 99, reset: 0 }),
  getClientIp: () => '203.0.113.5',
}))

import { GET } from '../route'

const BOOTSTRAP_SQL = `
  CREATE TABLE developers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, slug text, public_bio text);
  CREATE TABLE tools (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), developer_id uuid NOT NULL REFERENCES developers (id),
    name text NOT NULL, slug text NOT NULL UNIQUE, description text, category text, tags jsonb,
    current_version text NOT NULL DEFAULT '1.0.0', pricing_config jsonb, proxy_endpoint text,
    total_invocations integer NOT NULL DEFAULT 0, status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE tool_reviews (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tool_id uuid NOT NULL, rating smallint NOT NULL,
    comment text, status text NOT NULL DEFAULT 'visible', created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE tool_changelogs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tool_id uuid NOT NULL, version text NOT NULL,
    change_type text NOT NULL, summary text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
`

const UPSTREAM = 'https://upstream.example.com/private'
let pg: PGlite

beforeAll(async () => {
  pg = new PGlite()
  await pg.waitReady
  await pg.exec(BOOTSTRAP_SQL)
  holder.db = drizzle(pg, { schema })
  await pg.query(`INSERT INTO developers (name, slug) VALUES ('Ada', 'ada')`)
  await pg.query(
    `INSERT INTO tools (developer_id, name, slug, status, proxy_endpoint)
     SELECT id, t.name, t.slug, 'active', t.endpoint FROM developers,
       (VALUES ('Weather', 'weather', $1), ('Maps', 'maps', NULL)) AS t (name, slug, endpoint)`,
    [UPSTREAM],
  )
}, 60_000)

afterEach(() => vi.unstubAllGlobals())
afterAll(async () => {
  await pg?.close()
})

/** The quick start in the route's answer, which never holds the tool's own address. */
async function quickStart(slug: string) {
  const res = await GET(new NextRequest(`http://localhost/api/v1/discover/${slug}`), {
    params: Promise.resolve({ slug }),
  })
  const text = await res.text()
  expect(res.status, text).toBe(200)
  expect(text).not.toContain(UPSTREAM)
  expect(text).not.toContain('proxyEndpoint')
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

describe('GET /api/v1/discover/:slug quick start (pglite)', () => {
  it('calls a proxied tool through the proxy, with the key in a header', async () => {
    const { install, usage } = await quickStart('weather')
    expect(install).toBeNull()
    const { result, url, init } = await run(usage)
    expect(result).toBe('sunny')
    expect(url).toBe('https://settlegrid.ai/api/proxy/weather')
    expect(init).toMatchObject({ method: 'POST', headers: { 'x-api-key': 'YOUR_KEY' } })
  }, 20_000)

  it('says to fill in the address of a tool that its developer serves', async () => {
    const { usage } = await quickStart('maps')
    expect(usage).toContain("// Replace the URL with the address of the developer's own server.")
    // A reserved name: the key goes nowhere if the sample is run as it is.
    expect(new URL((await run(usage)).url).hostname).toBe('tool-server.example')
  }, 20_000)
})
