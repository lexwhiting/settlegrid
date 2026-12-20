/**
 * #151 part B: the ecosystem-metrics cron fails closed when the internal-account
 * list (INTERNAL_ACCOUNT_EMAILS) is not configured, instead of counting the
 * founder, admin and seed accounts as external users. With it configured, the
 * real Drizzle queries (tools LEFT JOIN developers, the developer scan and the
 * unclaimed count) run against pglite and internal accounts are excluded.
 *
 * Schema: a test-only CREATE TABLE bootstrap of only the columns these queries
 * read (no drizzle-kit, no migrations); fixtures are SQL inserts. Every pglite
 * statement is recorded, so "no query ran" is observed, not assumed.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'

const holder = vi.hoisted(() => ({ db: null as unknown }))
const { mockSendEmail, mockLogger } = vi.hoisted(() => ({
  mockSendEmail: vi.fn().mockResolvedValue(true),
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('@/lib/db', () => ({
  db: new Proxy(
    {},
    {
      get(_t, prop, recv) {
        const real = holder.db as Record<string | symbol, unknown>
        if (!real) throw new Error('pglite db not initialized')
        const value = Reflect.get(real, prop, recv)
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(real) : value
      },
    },
  ),
}))
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => 'ok' }))
vi.mock('@/lib/rate-limit', () => ({
  apiLimiter: {},
  checkRateLimit: vi.fn().mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: 0 }),
  getClientIp: () => '203.0.113.9',
}))
vi.mock('@/lib/email', () => ({ sendEmail: mockSendEmail }))
vi.mock('@/lib/logger', () => ({ logger: mockLogger }))

import { GET } from '@/app/api/cron/ecosystem-metrics/route'
import * as schema from '@/lib/db/schema'

const BOOTSTRAP_SQL = `
  CREATE TABLE developers (id uuid PRIMARY KEY, email text NOT NULL);
  CREATE TABLE tools (id uuid PRIMARY KEY, developer_id uuid REFERENCES developers(id), status text NOT NULL);
`
const SEED = '00000000-0000-0000-0000-0000000000d1'
const FOUNDER = '00000000-0000-0000-0000-0000000000d2'
const EXTERNAL = '00000000-0000-0000-0000-0000000000d3'
const ORG = '00000000-0000-0000-0000-0000000000d4'
const FIXTURES_SQL = `
  INSERT INTO developers (id, email) VALUES
    ('${SEED}', 'seed-fixture@gmail.com'),
    ('${FOUNDER}', 'founder-fixture+e2e@gmail.com'),
    ('${EXTERNAL}', 'dev@example.com'),
    ('${ORG}', 'ops@settlegrid.ai');
  INSERT INTO tools (id, developer_id, status) VALUES
    ('00000000-0000-0000-0000-0000000000a1', '${SEED}', 'active'),
    ('00000000-0000-0000-0000-0000000000a2', '${SEED}', 'active'),
    ('00000000-0000-0000-0000-0000000000a3', '${EXTERNAL}', 'active'),
    ('00000000-0000-0000-0000-0000000000a4', '${ORG}', 'active'),
    ('00000000-0000-0000-0000-0000000000a5', '${EXTERNAL}', 'draft'),
    ('00000000-0000-0000-0000-0000000000a6', NULL, 'unclaimed'),
    ('00000000-0000-0000-0000-0000000000a7', NULL, 'unclaimed');
`

let pg: PGlite
const statements: string[] = []

beforeAll(async () => {
  pg = new PGlite()
  await pg.waitReady
  await pg.exec(BOOTSTRAP_SQL)
  const query = pg.query.bind(pg)
  pg.query = ((sql: string, ...rest: unknown[]) => {
    statements.push(sql)
    return (query as (...a: unknown[]) => Promise<unknown>)(sql, ...rest)
  }) as typeof pg.query
  holder.db = drizzle(pg, { schema })
}, 60_000)

afterAll(async () => {
  await pg?.close()
})

beforeEach(async () => {
  vi.clearAllMocks()
  await pg.exec('TRUNCATE tools, developers')
  await pg.exec(FIXTURES_SQL)
  statements.length = 0
  vi.stubEnv('ADMIN_EMAILS', 'admin@example.com')
  // External fetches (npm, GitHub) are not under test.
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 500 })))
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const req = () => new NextRequest('http://localhost/api/cron/ecosystem-metrics', { headers: { authorization: 'Bearer x' } })

describe('GET /api/cron/ecosystem-metrics internal-account configuration', () => {
  it.each(['', '   ', ' , '])('fails closed with 500 when INTERNAL_ACCOUNT_EMAILS is %j: no query, no email', async (value) => {
    vi.stubEnv('INTERNAL_ACCOUNT_EMAILS', value)
    const res = await GET(req())
    expect(res.status).toBe(500)
    expect(JSON.stringify(await res.json())).toContain('CONFIG_ERROR')
    expect(statements).toHaveLength(0)
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockLogger.error).toHaveBeenCalledWith('cron.ecosystem_metrics.internal_accounts_unconfigured', {})
  })

  it('configured: real queries; seed, founder alias and org-domain accounts are excluded', async () => {
    vi.stubEnv('INTERNAL_ACCOUNT_EMAILS', 'seed-fixture@gmail.com, founder-fixture@gmail.com')
    const res = await GET(req())
    expect(res.status).toBe(200)
    const body = await res.json()
    const metrics = (body.data ?? body).metrics
    // 4 active tools: 2 seed-owned, 1 org-domain-owned, 1 external. Draft and unclaimed are not active.
    expect(metrics.activeToolsTotal).toBe(4)
    expect(metrics.activeToolsExternal).toBe(1)
    expect(metrics.totalUnclaimedTools).toBe(2)
    // 4 developers: seed, founder (+ alias), org domain, external.
    expect(metrics.developersTotal).toBe(4)
    expect(metrics.developersExternal).toBe(1)
    expect(statements.some((q) => /left join "developers"/i.test(q))).toBe(true)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockSendEmail.mock.calls[0][0].to).toBe('admin@example.com')
  })
})
