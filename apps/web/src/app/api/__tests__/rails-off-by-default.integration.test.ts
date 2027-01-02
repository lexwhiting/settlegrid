/**
 * The proxy refuses ACP and AP2, whichever keys and switches are set. The other AP2 routes stay
 * off until the AP2 switch is exactly "true". Real routes, adapters, credentials, queries and ledger on pglite, with a test-only SQL
 * fixture, except that the table of the AP2 records is made by its own migration. Redis and the outside servers are stand-ins. No settlement switch or key is set in
 * the environment: lib/env's readers stand in for the keys, and for a switch that is on.
 */
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'
import { createDispatchKernel, settlegrid, validateAp2CredentialString } from '@settlegrid/mcp'

const H = vi.hoisted(() => ({
  db: null as unknown,
  called: [] as string[], // every outside server that was called
  hasKeys: true, // whether the ACP and AP2 keys are set
  /** Whether AP2 is on. If not, the real reader is asked, which finds nothing set. */
  isAp2On: false,
  /** The proxy's routing mode: the adapter registry, or the older chain of checks. */
  unified: true,
  secret: '',
}))

vi.mock('@/lib/db', () => ({ get db() { return H.db } }))
vi.mock('@/lib/env', async (original) => {
  const env = await original<typeof import('@/lib/env')>()
  const keys = { isAcpEnabled: () => H.hasKeys, getAcpStripeKey: () => 'sk_test_fake', isAp2Enabled: () => H.hasKeys, getAp2SigningSecret: () => H.secret }
  return { ...env, ...keys, useUnifiedAdapters: () => H.unified, isAp2SettlementEnabled: () => H.isAp2On || env.isAp2SettlementEnabled() }
})
vi.mock('@/lib/redis', () => ({ getRedis: () => ({}), tryRedis: async () => null }))
vi.mock('@/lib/rate-limit', () => ({
  getClientIp: () => '192.0.2.1',
  ...{ sdkLimiter: {}, apiLimiter: {}, createRateLimiter: () => ({}) },
  ...{ checkRateLimit: async () => ({ success: true }), checkTieredRateLimit: async () => ({ success: true }) },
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
import { GET as cleanUp } from '@/app/api/cron/data-retention/route'
import { POST as verify } from '@/app/api/ap2/verify/route'
import { POST as settle } from '@/app/api/ap2/settle/route'
import { logger } from '@/lib/logger'
import { provisionCredentials, signJwt, verifyJwt, ap2CredentialKey } from '@/lib/settlement/ap2/credentials'
import { settleOnce } from '@/lib/ap2-admission'
import { recordSettlementEntry, verifyLedgerIntegrity } from '@/lib/settlement/ledger'

const DEV = '10000000-0000-4000-8000-000000000001'
const TOOL = '20000000-0000-4000-8000-000000000001'
const BUYER = '30000000-0000-4000-8000-000000000001'
const pg = new PGlite()
const WEB = path.resolve(__dirname, '../../../..')

beforeAll(async () => {
  H.db = drizzle(pg)
  const row = `id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz`
  await pg.exec(`
    CREATE TABLE developers (${row}, balance_cents int DEFAULT 0, log_retention_days int DEFAULT 90, webhook_log_retention_days int DEFAULT 30, audit_log_retention_days int DEFAULT 365);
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
    CREATE TABLE webhook_endpoints (${row}, developer_id uuid); CREATE TABLE webhook_deliveries (${row}, endpoint_id uuid);
    CREATE TABLE audit_logs (${row}, developer_id uuid); CREATE TABLE tool_health_checks (${row}, checked_at timestamptz);
    CREATE TABLE conversion_events (${row}); CREATE TABLE compliance_exports (${row}, request_type text, status text, completed_at timestamptz);
  `)
  await pg.exec(readFileSync(path.join(WEB, 'drizzle/0004_processed_webhook_events.sql'), 'utf8'))
}, 60_000)

beforeEach(async () => {
  Object.assign(H, { called: [], hasKeys: true, isAp2On: false, unified: true, secret: randomUUID() })
  vi.mocked(logger.info).mockClear()
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://settlegrid.ai')
  vi.stubGlobal('fetch', async (url: string) => {
    H.called.push(new URL(url).hostname)
    return Response.json({ id: 'cs_1', payment_status: 'paid', payment_intent: 'pi_1', amount_total: 200, currency: 'usd' })
  })
  await pg.exec(`
    TRUNCATE developers, tools, invocations, ledger_entries, processed_webhook_events;
    INSERT INTO developers (id) VALUES ('${DEV}');
    INSERT INTO tools (id, developer_id, slug, name, proxy_endpoint, pricing_config) VALUES
      ('${TOOL}', '${DEV}', 'demo', 'Demo', 'https://main.example', '{"defaultCostCents":200}'),
      ('${TOOL.replace('1', '2')}', '${DEV}', 'demo-2', 'Demo 2', 'https://main.example', '{"defaultCostCents":200}'),
      ('${TOOL.replace('1', '3')}', '${DEV}', 'free', 'Free', 'https://main.example', '{"defaultCostCents":0}');
  `)
})

afterAll(() => (vi.unstubAllEnvs(), vi.unstubAllGlobals(), pg.close()))

const post = (body: object, headers: Record<string, string> = {}) =>
  new NextRequest('https://settlegrid.ai/', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })

/** AP2 collects no money, so nothing about it is in the money ledger, which balances and is what reconciliation reads. */
afterEach(async () => expect(await verifyLedgerIntegrity()).toMatchObject({ balanced: true, entryCount: 0 }))

const viaProxy = (headers: Record<string, string>) => proxy(post({ q: 1 }, headers), { params: Promise.resolve({ slug: 'demo' }) })
/** How the proxy has routed its requests. */
const routes = () => vi.mocked(logger.info).mock.calls.flatMap(([what, details]) => (what === 'proxy.dispatch' ? [details?.path] : []))
const MODES = ['unified-adapter', 'legacy-13-branch']
/** Every header that marks a request as ACP or AP2. */
const ACP_HEADERS = ['x-acp-token: cs_1', 'x-acp-session-id: cs_1', 'x-settlegrid-protocol: acp', 'authorization: Bearer acp_1']
const AP2_HEADERS = ['x-ap2-credential: VDC', 'x-ap2-mandate: m_1', 'x-settlegrid-protocol: ap2', 'authorization: Bearer ap2_VDC']
const one = async (query: string) => (await pg.query<{ v: number }>(query)).rows[0].v
const earned = () => one('SELECT balance_cents v FROM developers')
const callsRecorded = () => one('SELECT count(*)::int v FROM invocations')
/** The records of settled calls. */
const settledCalls = async () => (await pg.query<{ id: string; what: string }>("SELECT event_id AS id, event_type AS what FROM processed_webhook_events WHERE event_id LIKE 'ap2-settled:%' ORDER BY event_id")).rows
  .map(({ id, what }) => ({ operationId: id.replace('ap2-settled:', ''), ...JSON.parse(what) }))

const provision = () => skills(post({ skill: 'provision_credentials', params: { consumerId: BUYER, paymentMethodType: 'settlegrid_balance', amountCents: 500, currency: 'USD', merchantId: 'settlegrid_platform' } }))
/** A correctly signed credential, made without the route. */
const made = (amountCents: number) => provisionCredentials(BUYER, 'settlegrid_balance', amountCents, 'USD', 'settlegrid_platform')
const credential = () => made(500).vdc
const ap2Call = (toolSlug = 'demo', method = 'default', proof = credential()) => ({ protocol: 'ap2', toolSlug, method, paymentContext: { payment: { type: 'vdc', proof } } })
/** The call, after verify has admitted its credential for it. */
const admitted = async <T extends object>(call: T) => (expect(await (await verify(post(call))).json()).toEqual({ valid: true }), call)
/** How a settle request is answered. */
const settled = (body: object) => settle(post(body)).then(async (reply) => {
  const { status, code, operationId } = await reply.json()
  return { http: reply.status, is: status ?? code, operationId }
})

it.each([[undefined, false], ['', false], ['false', false], ['1', false], ['TRUE', false], [' true', false], ['true', true]])('the AP2 switch with the value %j counts as on: %s', async (value, on) => {
  const { isAp2SettlementEnabled } = await vi.importActual<typeof import('@/lib/env')>('@/lib/env')
  expect(isAp2SettlementEnabled(value)).toBe(on)
})

describe.each([
  ['its keys are not set', false, false], ['its keys are set', true, false], ['its keys and the AP2 switch are set', true, true],
])('the proxy refuses a rail when %s', (_case, hasKeys, isAp2On) => {
  it.each(MODES.flatMap((route) => [...ACP_HEADERS.map((header) => ['ACP', route, header]), ...AP2_HEADERS.map((header) => ['AP2', route, header])]))('%s: before Stripe or the tool is called (%s, %s)', async (rail, route, header) => {
    const sent = header.replace('VDC', credential())
    Object.assign(H, { hasKeys, isAp2On, unified: route === 'unified-adapter' })
    const reply = await viaProxy(Object.fromEntries([sent.split(': ')]))
    expect(routes()).toEqual([route])
    expect([reply.status, await reply.json()]).toEqual([503, expect.objectContaining({ code: 'SETTLEMENT_NOT_CONFIGURED', error: expect.stringContaining(rail) })])
    expect([H.called, await earned(), await callsRecorded(), await settledCalls()]).toEqual([[], 0, 0, []])
  })
})

describe('when the AP2 switch is not set', () => {
  it('no AP2 credential is given out, and a correct one is not accepted', async () => {
    const given = await provision()
    expect([given.status, (await given.json()).data]).toEqual([503, undefined])
    const checked = await verify(post(ap2Call()))
    expect([checked.status, await checked.json()]).toEqual([200, expect.objectContaining({ valid: false, code: 'AP2_NOT_CONFIGURED' })])
    expect((await settle(post(ap2Call()))).status).toBe(503)
    expect([H.called, await earned(), await callsRecorded(), await settledCalls()]).toEqual([[], 0, 0, []])
  })
})

describe('when the AP2 switch is on', () => {
  beforeEach(() => void (H.isAp2On = true))

  it('a credential is given out and accepted', async () => {
    expect((await (await provision()).json()).data.vdc).toBeTruthy()
    expect(await (await verify(post(ap2Call()))).json()).toMatchObject({ valid: true })
    expect([H.called, await earned(), await callsRecorded(), await settledCalls()]).toEqual([[], 0, 0, []])
  })

  it('a credential settles one call, for the tool and method that verify admitted, and adds nothing to a balance', async () => {
    expect([await settled(ap2Call()), await settledCalls()]).toEqual([{ http: 409, is: 'AP2_CREDENTIAL_USED', operationId: undefined }, []]) // not admitted
    const [mine, other] = [credential(), credential()]
    const uses = [await admitted(ap2Call('demo', 'default', mine)), ap2Call('demo', 'default', mine), ap2Call('demo', 'second', mine), ap2Call('demo-2', 'default', mine)]
    const answers = await Promise.all([...uses, await admitted(ap2Call('demo', 'default', other))].map(settled))
    for (const use of uses) answers.push(await settled(use)) // and once more, one after the other

    const ok = answers.filter(({ http }) => http === 200)
    expect(ok).toEqual([expect.objectContaining({ is: 'settled' }), { ...answers[4], is: 'settled' }])
    expect(answers.filter(({ http }) => http !== 200)).toEqual(Array(7).fill({ http: 409, is: 'AP2_CREDENTIAL_USED', operationId: undefined }))
    const used = uses[0]
    const row = (answer: typeof ok[0]) => ({ operationId: answer.operationId, toolId: TOOL, method: used.method, costCents: 200 })
    expect(await settledCalls()).toEqual([row(ok[0]), row(ok[1])].sort((a, b) => (a.operationId < b.operationId ? -1 : 1)))
    expect([H.called, await earned(), await callsRecorded()]).toEqual([[], 0, 0])
  })

  it('the longest method and key are kept whole, whatever they are written with', async () => {
    const [method, idempotencyKey] = ['m"\\\n€', 'k😀"\\'].map((text) => text.repeat(40).slice(0, 200))
    expect([method.length, idempotencyKey.length]).toEqual([200, 200])
    const mine = { ...(await admitted(ap2Call('demo', method))), idempotencyKey }
    const first = await settled(mine)
    expect([first.is, await settled(mine), await settledCalls()]).toEqual(['settled', first, [{ operationId: first.operationId, toolId: TOOL, method, key: idempotencyKey, costCents: 200 }]])
    for (const other of [{ idempotencyKey: `${idempotencyKey.slice(0, -1)}x` }, { method: `${method.slice(0, -1)}x` }]) expect((await settled({ ...mine, ...other })).http).toBe(409)
    for (const tooLong of [{ idempotencyKey: `${idempotencyKey}x` }, { method: `${method}x` }]) expect((await settled({ ...mine, ...tooLong })).http).toBe(422)
  })

  it('years later the clean-up job has left the records, and a credential is still used up', async () => {
    const [call, unsettled] = [await admitted(ap2Call()), await admitted(ap2Call())]
    const mine = { ...call, idempotencyKey: randomUUID() }
    const first = await settled(mine)
    const records = () => pg.query('SELECT event_id, event_type, processed_at FROM processed_webhook_events ORDER BY event_id').then(({ rows }) => rows)
    await pg.exec(`UPDATE processed_webhook_events SET processed_at = now() - interval '5 years';
      INSERT INTO invocations (tool_id, created_at) VALUES ('${TOOL}', now() - interval '5 years');
      INSERT INTO audit_logs (developer_id, created_at) VALUES ('${DEV}', now() - interval '5 years');
      INSERT INTO conversion_events (created_at) VALUES (now() - interval '5 years');`)
    const before = await records()
    vi.stubEnv('CRON_SECRET', H.secret)
    const report = await (await cleanUp(new NextRequest('https://settlegrid.ai/', { headers: { authorization: `Bearer ${H.secret}` } }))).json()
    expect(report).toMatchObject({ invocations: 1, auditLogs: 1, conversionEvents: 1 })
    expect([before.length, await records()]).toEqual([3, before])

    const ask = async (body: object) => (await (await verify(post(body))).json()).code
    expect([await ask(call), await ask(unsettled), await settled(mine), (await settled(call)).http]).toEqual(['AP2_CREDENTIAL_USED', 'AP2_CREDENTIAL_USED', first, 409])
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5 * 365 * 24 * 3600_000 })
    try {
      expect([await ask(call), await ask(unsettled), await settled(mine), (await settled(call)).http, (await settled(unsettled)).http]).toEqual(['AP2_CREDENTIAL_EXPIRED', 'AP2_CREDENTIAL_EXPIRED', first, 402, 402])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a credential is not settled if that cannot be recorded, and the same call can be settled after that', async () => {
    const call = await admitted(ap2Call())
    await pg.exec("ALTER TABLE processed_webhook_events ADD CONSTRAINT lost CHECK (event_id NOT LIKE 'ap2-settled:%')")
    expect((await settled(call)).http).toBe(500)
    await pg.exec('ALTER TABLE processed_webhook_events DROP CONSTRAINT lost')
    expect([await settledCalls(), (await settled(call)).is, (await settledCalls()).length]).toEqual([[], 'settled', 1])
  })

  it('a call without a price takes no credential, a new one or a used one', async () => {
    const [fresh, used] = [credential(), credential()]
    await settled(await admitted(ap2Call('demo', 'default', used)))
    for (const proof of [fresh, fresh, used]) {
      expect(await (await verify(post(ap2Call('free', 'default', proof)))).json()).toMatchObject({ valid: false, code: 'AP2_NO_PRICE' })
      expect(await settled(ap2Call('free', 'default', proof))).toEqual({ http: 409, is: 'AP2_NO_PRICE', operationId: undefined })
    }
    expect([(await settled(await admitted(ap2Call('demo', 'default', fresh)))).is, (await settledCalls()).length]).toEqual(['settled', 2])
  })

  it('a tool server that got no answer can ask again with the key of its call, and no other call can', async () => {
    const call = await admitted(ap2Call())
    const mine = { ...call, idempotencyKey: randomUUID() }
    // The entry is written, and the connection to the database is lost right after that.
    const db = H.db as ReturnType<typeof drizzle>
    const lost = vi.spyOn(db, 'insert').mockImplementationOnce((table) => {
      const values = db.insert(table).values.bind(db.insert(table))
      return { values: (row: never) => ({ onConflictDoNothing: () => ({ returning: async () => { await values(row); throw new Error('connection lost') } }) }) } as never
    })
    expect((await settled(mine)).http).toBe(500)
    lost.mockRestore()
    const entry = await settledCalls()
    expect(entry).toHaveLength(1)

    for (const other of [call, { ...mine, idempotencyKey: randomUUID() }, { ...mine, method: 'second' }, { ...mine, toolSlug: 'demo-2' }]) {
      expect(await settled(other)).toMatchObject({ http: 409, is: 'AP2_CREDENTIAL_USED' })
    }
    for (let i = 0; i < 2; i++) expect(await settled(mine)).toEqual({ http: 200, is: 'settled', operationId: entry[0].operationId })
    expect(await settledCalls()).toEqual(entry)
  })

  it.each([
    ['costs more now', `UPDATE tools SET pricing_config = '{"defaultCostCents":300}'`],
    ['costs more than the credential is for', `UPDATE tools SET pricing_config = '{"defaultCostCents":900}'`],
    ['costs less now', `UPDATE tools SET pricing_config = '{"defaultCostCents":100}'`],
    ['has no price any more', `UPDATE tools SET pricing_config = '{"defaultCostCents":0}'`],
    ['is switched off', `UPDATE tools SET status = 'disabled'`],
    ['is the same, and the credential has expired', ''],
  ])('the same call asked again gets what was settled, when the tool %s', async (_case, change) => {
    const mine = { ...(await admitted(ap2Call())), idempotencyKey: randomUUID() }
    const ask = async (body: object) => { const reply = await settle(post(body)); return [reply.status, await reply.json()] }
    const first = await ask(mine)
    expect(first).toEqual([200, expect.objectContaining({ status: 'settled', costCents: 200 })])
    const entry = await settledCalls()
    if (change) await pg.exec(change)
    else vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 30 * 24 * 3600_000 })
    try {
      expect([await ask(mine), await ask(mine)]).toEqual([first, first])
      for (const other of [{ ...mine, method: 'second' }, { ...mine, toolSlug: 'demo-2' }, { ...mine, idempotencyKey: randomUUID() }]) expect((await ask(other))[0]).not.toBe(200)
    } finally {
      vi.useRealTimers()
    }
    expect([await settledCalls(), entry]).toEqual([entry, [expect.objectContaining({ costCents: 200 })]])
  })

  /** Calls a tool through the SDK's dispatcher, with the real verify and settle routes behind it. Gives the HTTP status. */
  const viaSdk = async (proof: string, handler: () => unknown, toolSlug = 'demo') => {
    vi.stubGlobal('fetch', async (url: string, init: { body: string }) => (url.endsWith('/verify') ? verify : settle)(post(JSON.parse(init.body))))
    const kernel = createDispatchKernel(settlegrid.init({ toolSlug, pricing: { defaultCostCents: 200 }, toolSecret: randomUUID(), apiUrl: 'https://settlegrid.ai' }))
    return (await kernel.handle(new Request('https://tool.example/', { method: 'POST', headers: { 'x-ap2-credential': proof } }), async () => handler())).status
  }

  it('through the SDK, a credential runs a tool once: at the same time, one after the other, and for another tool', async () => {
    const [proof, other, run] = [credential(), credential(), vi.fn(() => ({ ok: true }))]
    const answers = await Promise.all([viaSdk(proof, run), viaSdk(proof, run), viaSdk(proof, run, 'demo-2')])
    expect([answers.sort(), run.mock.calls.length, (await settledCalls()).length]).toEqual([[200, 402, 402], 1, 1])
    expect([await viaSdk(proof, run), await viaSdk(proof, run, 'demo-2'), run.mock.calls.length]).toEqual([402, 402, 1])
    expect([await viaSdk(other, run), run.mock.calls.length, (await settledCalls()).length]).toEqual([200, 2, 2])
  })

  it('through the SDK, a credential is used up by a tool that fails, and not by a check that fails', async () => {
    const [proof, run] = [credential(), vi.fn(() => { throw new Error('tool failed') })]
    await pg.exec('ALTER TABLE processed_webhook_events RENAME TO gone')
    const unchecked = [(await viaSdk(proof, run)) >= 500, run.mock.calls.length]
    await pg.exec('ALTER TABLE gone RENAME TO processed_webhook_events')
    expect([...unchecked, (await viaSdk(proof, run)) >= 400, run.mock.calls.length]).toEqual([true, 0, true, 1])
    expect([await viaSdk(proof, run), run.mock.calls.length, await settledCalls()]).toEqual([402, 1, []])
  })

  it('a credential of an earlier version, settled there or not, runs nothing, and that version refuses a new one', async () => {
    const [fresh, run] = [credential(), vi.fn()]
    const old = signJwt(verifyJwt(fresh, ap2CredentialKey())!, H.secret)
    const earlier = async (proof: string) => validateAp2CredentialString(proof, { enabled: true, signingSecret: H.secret, toolConfig: { slug: 'demo', costCents: 200, displayName: 'Demo' } })
    const { valid, transactionId } = await earlier(old)
    expect([valid, (await earlier(fresh)).valid]).toEqual([true, false])
    expect([await viaSdk(old, run), (await settled(ap2Call('demo', 'default', old))).http]).toEqual([402, 402])
    await recordSettlementEntry({ invocationId: transactionId!, rail: 'ap2', protocol: 'ap2', amountCents: 200, currency: 'USD', takeBps: 0, status: 'settled', settledAt: new Date().toISOString(), accountId: DEV, metadata: {} })
    expect([await viaSdk(old, run), (await settled(ap2Call('demo', 'default', old))).http, run.mock.calls.length, await settledCalls()]).toEqual([402, 402, 0, []])
    await pg.exec('TRUNCATE ledger_entries') // what the earlier version wrote
  })

  it('a repeated call gets its first amount, also at the same time', async () => {
    const call = { operationId: 'call-1', toolId: TOOL, method: 'default', key: 'key-1' }
    const answers = await Promise.all([200, 300, 300].map((costCents) => settleOnce(call, costCents)))
    const [{ costCents: kept }] = await settledCalls()
    expect([...answers, await settleOnce(call, 400)]).toEqual(Array(4).fill(kept))
    for (const other of [{ key: 'key-2' }, { key: undefined }, { method: 'second' }, { toolId: BUYER }]) expect(await settleOnce({ ...call, ...other }, 200)).toBeNull()
    expect(await settledCalls()).toHaveLength(1)
  })

  it('a credential has one spelling: every other one of the same bytes or claims is refused, before and after it is used', async () => {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    let proof = credential()
    while (!/\.[^.]*[-_][^.]*$/.test(proof)) proof = credential()
    const [head, claims, signature] = proof.split('.')
    const sameBytes = (text: string) => Buffer.from(text, 'base64url').equals(Buffer.from(signature, 'base64url'))
    const signatures = [...[...letters].map((last) => signature.slice(0, -1) + last), `${signature}=`, signature.replaceAll('-', '+').replaceAll('_', '/')].filter((text) => text !== signature && sameBytes(text))
    expect(signatures).toHaveLength(5) // three other last letters, padding, and the other alphabet
    const respelled = (part: string) => Buffer.from(JSON.stringify(JSON.parse(Buffer.from(part, 'base64url').toString()), null, 1)).toString('base64url')
    const others = [...signatures.map((text) => `${head}.${claims}.${text}`), `${head}=.${claims}.${signature}`, `${head}.${claims}=.${signature}`, `${respelled(head)}.${claims}.${signature}`, `${head}.${respelled(claims)}.${signature}`, `${proof}.`, `${proof} `, ` ${proof}`, `ap2_${proof}`]
    const refused = async () => {
      for (const other of others) {
        expect(await (await verify(post(ap2Call('demo', 'default', other)))).json()).toMatchObject({ valid: false, code: 'AP2_CREDENTIAL_INVALID' })
        expect(await settled(ap2Call('demo', 'default', other))).toMatchObject({ http: 402, is: 'AP2_CREDENTIAL_INVALID' })
      }
    }
    await refused()
    expect((await settled(await admitted(ap2Call('demo', 'default', proof)))).is).toBe('settled')
    await refused()
    expect(await settledCalls()).toHaveLength(1)
  })

  it('a credential that the proxy refused can still be settled', async () => {
    const call = ap2Call()
    expect((await viaProxy({ 'x-ap2-credential': call.paymentContext.payment.proof })).status).toBe(503)
    expect((await settled(await admitted(call))).is).toBe('settled')
    expect((await viaProxy({ 'x-ap2-credential': call.paymentContext.payment.proof })).status).toBe(503)
    expect([H.called, await earned(), await callsRecorded(), (await settledCalls()).length]).toEqual([[], 0, 0, 1])
  })

  it.each([
    ['is signed with another key', () => { const { vdc } = made(500); H.secret = randomUUID(); return vdc }],
    ['is changed', () => made(500).vdc.replace(/\.[^.]+\./, (part) => part.replace(/.(.)\.$/, 'A$1.'))],
    ['is for less than the price', () => made(199).vdc],
    ['has expired', () => { vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 30 * 24 * 3600_000 }); const { vdc } = made(500); vi.useRealTimers(); return vdc }],
    ['is missing', () => undefined],
  ])('a credential that %s is not settled', async (_name, proof) => {
    const reply = await settle(post({ ...ap2Call(), paymentContext: { payment: { type: 'vdc', proof: proof() } } }))
    expect([reply.status, H.called, await earned(), await settledCalls()]).toEqual([402, [], 0, []])
  })
})

it('the agent card lists no credential skill', async () => {
  const card = await (await agentCard(new NextRequest('https://settlegrid.ai/api/a2a'))).json()
  expect(card.skills).toEqual(['get_eligible_payment_methods', 'verify_intent_mandate', 'verify_cart_mandate'])
  expect(card.ap2_roles).toEqual([])
})

it('nothing deletes the AP2 records: all code that deletes from that table names one id, such as that of a Stripe event, and no AP2 code or migration does', () => {
  const files = ['src', 'drizzle'].flatMap((folder) => readdirSync(path.join(WEB, folder), { recursive: true, encoding: 'utf8' }).map((file) => path.join(folder, file)))
    .filter((file) => /\.(ts|tsx|sql)$/.test(file) && !/__tests__|\.test\./.test(file))
  const found = files.flatMap((file) => {
    const code = readFileSync(path.join(WEB, file), 'utf8')
    const deletes = code.match(/\.delete\(\s*(\w+\.)?processedWebhookEvents\s*\)\s*\.where\(.*\)|(DELETE\s+FROM|TRUNCATE|DROP\s+TABLE|ALTER\s+TABLE)[^;`]*processed_webhook_events/gi) ?? []
    expect(code.match(/\.delete\(\s*(\w+\.)?processedWebhookEvents/g) ?? []).toHaveLength(deletes.length)
    return deletes.map((text) => `${file} ${text.replace(/\s+/g, '')}`)
  })
  expect([files.length > 500, found.length > 0]).toEqual([true, true])
  expect(found.filter((text) => !/^src\S+ \.delete\(processedWebhookEvents\)\.where\(eq\(processedWebhookEvents\.eventId,[\w.]+\)\)$/.test(text) || /ap2/i.test(text))).toEqual([])
})
