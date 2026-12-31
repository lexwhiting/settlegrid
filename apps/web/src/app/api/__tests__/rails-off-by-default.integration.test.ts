/**
 * ACP is off. AP2 stays off until its switch is exactly "true". Both also when their keys are
 * set. Real routes, adapters, credentials, queries and ledger on pglite, with a test-only SQL
 * fixture. Redis and the outside servers are stand-ins. No settlement switch or key is set in
 * the environment: lib/env's readers stand in for the keys, and for a switch that is on.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'

const H = vi.hoisted(() => ({
  db: null as unknown,
  /** Every outside server that was called. */
  called: [] as string[],
  after: [] as Promise<unknown>[],
  /** Whether AP2 is on. If not, the real reader is asked, which finds nothing set. */
  isAp2On: false,
  /** The proxy's routing mode: the adapter registry, or the older chain of checks. */
  unified: true,
  secret: '',
}))

vi.mock('@/lib/db', () => ({
  get db() {
    return H.db
  },
}))
vi.mock('@/lib/env', async (original) => {
  const env = await original<typeof import('@/lib/env')>()
  return {
    ...env,
    isAcpEnabled: () => true,
    getAcpStripeKey: () => 'sk_test_fake',
    isAp2Enabled: () => true,
    getAp2SigningSecret: () => H.secret,
    useUnifiedAdapters: () => H.unified,
    isAp2SettlementEnabled: () => H.isAp2On || env.isAp2SettlementEnabled(),
  }
})
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (task: () => Promise<unknown>) => void H.after.push(Promise.resolve(task())),
}))
vi.mock('@/lib/redis', () => ({ getRedis: () => ({}), tryRedis: async () => null }))
vi.mock('@/lib/rate-limit', () => ({
  getClientIp: () => '192.0.2.1',
  sdkLimiter: {},
  apiLimiter: {},
  createRateLimiter: () => ({}),
  checkRateLimit: async () => ({ success: true }),
  checkTieredRateLimit: async () => ({ success: true }),
}))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/safe-egress', () => ({
  SsrfBlockedError: class SsrfBlockedError extends Error {},
  assertSafeUrlSync: () => {},
  safeFetch: async (url: string) => {
    H.called.push(new URL(url).hostname)
    return Response.json({ ok: true })
  },
}))

import { POST as proxy } from '@/app/api/proxy/[slug]/route'
import { POST as skills } from '@/app/api/a2a/skills/route'
import { GET as agentCard } from '@/app/api/a2a/route'
import { POST as verify } from '@/app/api/ap2/verify/route'
import { POST as settle } from '@/app/api/ap2/settle/route'
import { logger } from '@/lib/logger'
import { provisionCredentials } from '@/lib/settlement/ap2/credentials'

const DEV = '10000000-0000-4000-8000-000000000001'
const TOOL = '20000000-0000-4000-8000-000000000001'
const BUYER = '30000000-0000-4000-8000-000000000001'
const pg = new PGlite()

beforeAll(async () => {
  H.db = drizzle(pg)
  const row = `id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz`
  await pg.exec(`
    CREATE TABLE developers (${row}, balance_cents int DEFAULT 0);
    CREATE TABLE tools (${row}, developer_id uuid, slug text, name text, status text DEFAULT 'active', category text,
      proxy_endpoint text, pricing_config jsonb, total_invocations int DEFAULT 0, total_revenue_cents int DEFAULT 0);
    CREATE TABLE invocations (${row}, tool_id uuid, consumer_id uuid, api_key_id uuid, method text, cost_cents int,
      latency_ms int, status text, session_id text, is_test boolean DEFAULT false, referral_code text,
      is_flagged boolean DEFAULT false, metadata jsonb);
    CREATE TABLE ledger_entries (${row}, account_id uuid NOT NULL, entry_type text NOT NULL, amount_cents int NOT NULL CHECK (amount_cents > 0),
      currency_code text NOT NULL, category text NOT NULL, operation_id text, batch_id text, counterparty_account_id uuid, description text NOT NULL,
      metadata jsonb, tax_cents int NOT NULL DEFAULT 0, tax_jurisdiction text, session_id uuid, rail text, protocol text, take_bps int, take_cents int,
      settlement_status text, settled_at timestamptz, external_ref text, last_reconciled_at timestamptz, credited_at timestamptz,
      authorization_signals jsonb, authorization_artifact text);
  `)
}, 60_000)

beforeEach(async () => {
  H.called = []
  H.after = []
  H.isAp2On = false
  H.unified = true
  vi.mocked(logger.info).mockClear()
  H.secret = randomUUID()
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://settlegrid.ai')
  vi.stubGlobal('fetch', async (url: string) => {
    H.called.push(new URL(url).hostname)
    return Response.json({ id: 'cs_1', payment_status: 'paid', payment_intent: 'pi_1', amount_total: 200, currency: 'usd' })
  })
  await pg.exec(`
    TRUNCATE developers, tools, invocations, ledger_entries;
    INSERT INTO developers (id) VALUES ('${DEV}');
    INSERT INTO tools (id, developer_id, slug, name, proxy_endpoint, pricing_config) VALUES
      ('${TOOL}', '${DEV}', 'demo', 'Demo', 'https://main.example', '{"defaultCostCents":200}');
  `)
})

afterAll(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await pg.close()
})

const post = (body: object, headers: Record<string, string> = {}) =>
  new NextRequest('https://settlegrid.ai/', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })

async function viaProxy(headers: Record<string, string>) {
  const reply = await proxy(post({ q: 1 }, headers), { params: Promise.resolve({ slug: 'demo' }) })
  await Promise.all(H.after)
  return reply
}
/** How the proxy has routed its requests. */
const routes = () => vi.mocked(logger.info).mock.calls.flatMap(([what, details]) => (what === 'proxy.dispatch' ? [details?.path] : []))
const MODES = ['unified-adapter', 'legacy-13-branch']
/** Every header that marks a request as ACP. */
const ACP_HEADERS = ['x-acp-token: cs_1', 'x-acp-session-id: cs_1', 'x-settlegrid-protocol: acp', 'authorization: Bearer acp_1']
const one = async (query: string) => (await pg.query<{ v: number }>(query)).rows[0].v
const earned = () => one('SELECT balance_cents v FROM developers')
const callsRecorded = () => one('SELECT count(*)::int v FROM invocations')

const ledger = async () => (await pg.query('SELECT operation_id, account_id, rail, amount_cents, settlement_status, settled_at IS NOT NULL AS is_settled FROM ledger_entries ORDER BY operation_id')).rows

const provision = () =>
  skills(post({
    skill: 'provision_credentials',
    params: { consumerId: BUYER, paymentMethodType: 'settlegrid_balance', amountCents: 500, currency: 'USD', merchantId: 'settlegrid_platform' },
  }))
/** A correctly signed credential, made without the route. */
const made = (amountCents: number) => provisionCredentials(BUYER, 'settlegrid_balance', amountCents, 'USD', 'settlegrid_platform')
const credential = () => made(500).vdc
const ap2Call = () => ({ protocol: 'ap2', toolSlug: 'demo', method: 'default', paymentContext: { payment: { type: 'vdc', proof: credential() } } })

it.each([
  [undefined, false], ['', false], ['false', false], ['1', false], ['TRUE', false], [' true', false], ['true', true],
])('the AP2 switch with the value %j counts as on: %s', async (value, on) => {
  const { isAp2SettlementEnabled } = await vi.importActual<typeof import('@/lib/env')>('@/lib/env')
  expect(isAp2SettlementEnabled(value)).toBe(on)
})

describe('when the switches are not set', () => {
  it.each(MODES.flatMap((route) => ACP_HEADERS.map((header) => [route, header])))('a paid ACP checkout is refused before Stripe or the tool is called (%s, %s)', async (route, header) => {
    H.unified = route === 'unified-adapter'
    const reply = await viaProxy(Object.fromEntries([header.split(': ')]))
    expect(routes()).toEqual([route])
    expect([reply.status, (await reply.json()).code]).toEqual([503, 'SETTLEMENT_NOT_CONFIGURED'])
    expect([H.called, await earned(), await callsRecorded()]).toEqual([[], 0, 0])
  })

  it('no AP2 credential is given out, and a correct one is not accepted', async () => {
    const given = await provision()
    expect([given.status, (await given.json()).data]).toEqual([503, undefined])

    const checked = await verify(post(ap2Call()))
    expect([checked.status, await checked.json()]).toEqual([200, expect.objectContaining({ valid: false, code: 'AP2_NOT_CONFIGURED' })])
    expect((await settle(post(ap2Call()))).status).toBe(503)
    expect((await viaProxy({ 'x-settlegrid-protocol': 'ap2', 'x-ap2-credential': credential() })).status).toBe(503)
    await Promise.all(H.after)
    expect([H.called, await earned(), await callsRecorded(), await ledger()]).toEqual([[], 0, 0, []])
  })
})

describe('when the AP2 switch is on', () => {
  beforeEach(() => void (H.isAp2On = true))

  it('a credential is given out and accepted, and ACP stays off', async () => {
    expect((await (await provision()).json()).data.vdc).toBeTruthy()
    expect(await (await verify(post(ap2Call()))).json()).toMatchObject({ valid: true })
    for (const mode of MODES) {
      H.unified = mode === MODES[0]
      expect((await viaProxy({ 'x-acp-token': 'cs_1' })).status).toBe(503)
    }
    expect([H.called, await earned(), await callsRecorded(), await ledger()]).toEqual([[], 0, 0, []])
  })

  it('a credential is recorded as settled once, however often it is sent, and settling adds nothing to a balance', async () => {
    const [call, other] = [ap2Call(), ap2Call()]
    const replies = await Promise.all([call, call, other, call].map(async (body) => (await settle(post(body))).json()))
    replies.push(await (await settle(post(call))).json())
    await Promise.all(H.after)
    const [first, , second] = replies.map(({ operationId }) => operationId as string)
    expect(replies.map(({ operationId }) => operationId)).toEqual([first, first, second, first, first])
    const row = { account_id: DEV, rail: 'ap2', amount_cents: 200, settlement_status: 'settled', is_settled: true }
    expect(await ledger()).toEqual([first, second].sort().map((operation_id) => ({ operation_id, ...row })))
    expect([H.called, await earned(), await callsRecorded()]).toEqual([[], 0, 0])
  })

  it.each([
    ['is signed with another key', () => { const { vdc } = made(500); H.secret = randomUUID(); return vdc }],
    ['is changed', () => made(500).vdc.replace(/\.[^.]+\./, (part) => part.replace(/.(.)\.$/, 'A$1.'))],
    ['is for less than the price', () => made(199).vdc],
    ['has expired', () => { vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 30 * 24 * 3600_000 }); const { vdc } = made(500); vi.useRealTimers(); return vdc }],
    ['is missing', () => undefined],
  ])('a credential that %s is not settled', async (_name, proof) => {
    const reply = await settle(post({ ...ap2Call(), paymentContext: { payment: { type: 'vdc', proof: proof() } } }))
    await Promise.all(H.after)
    expect([reply.status, H.called, await earned(), await ledger()]).toEqual([402, [], 0, []])
  })
})

it('the agent card lists no credential skill', async () => {
  const card = await (await agentCard(new NextRequest('https://settlegrid.ai/api/a2a'))).json()
  expect(card.skills).toEqual(['get_eligible_payment_methods', 'verify_intent_mandate', 'verify_cart_mandate'])
  expect(card.ap2_roles).toEqual([])
})
