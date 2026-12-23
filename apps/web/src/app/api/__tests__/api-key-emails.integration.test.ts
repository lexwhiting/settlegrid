/**
 * The four API-key emails are security notices. Each route replies without waiting
 * for its email, but must hand the pending send to after(), which keeps the function
 * running until it settles. Real routes, email code and queries on pglite, with a
 * test-only SQL fixture; the email provider's reply is held open.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { drizzle } from 'drizzle-orm/pglite'
import { NextRequest } from 'next/server'

const H = vi.hoisted(() => ({ db: null as unknown, after: vi.fn() }))
vi.mock('next/server', async (original) => ({ ...(await original<typeof import('next/server')>()), after: H.after }))
vi.mock('@/lib/db', () => ({
  get db() {
    return H.db
  },
}))
vi.mock('@/lib/middleware/auth', () => ({
  requireConsumer: async () => ({ id: BUYER, email: 'buyer@example.com' }),
  requireDeveloper: async () => ({ id: DEV, email: 'dev@example.com' }),
}))
vi.mock('@/lib/rate-limit', () => ({
  getClientIp: () => '192.0.2.1',
  apiLimiter: {},
  checkRateLimit: async () => ({ success: true }),
}))
vi.mock('@/lib/audit', () => ({ writeAuditLog: async () => {} }))

import { POST as createConsumerKey } from '@/app/api/consumer/keys/route'
import { DELETE as revokeConsumerKey } from '@/app/api/consumer/keys/[id]/route'
import { POST as createPublisherKey } from '@/app/api/dashboard/developer/api-keys/route'
import { DELETE as revokePublisherKey } from '@/app/api/dashboard/developer/api-keys/[id]/route'
import { logger } from '@/lib/logger'

const DEV = '10000000-0000-4000-8000-000000000001'
const TOOL = '20000000-0000-4000-8000-000000000001'
const BUYER = '30000000-0000-4000-8000-000000000001'
const KEY_ID = '40000000-0000-4000-8000-000000000001'
const pg = new PGlite()
let provider: { accept: () => void; fail: () => void }
const sentTo: string[] = []

beforeAll(async () => {
  H.db = drizzle(pg)
  await pg.exec(`
    CREATE TABLE developers (id uuid PRIMARY KEY, notification_preferences jsonb);
    CREATE TABLE tools (id uuid PRIMARY KEY, developer_id uuid NOT NULL, name text NOT NULL, status text NOT NULL);
    CREATE TABLE consumers (id uuid PRIMARY KEY, global_balance_cents integer NOT NULL);
    CREATE TABLE consumer_tool_balances (consumer_id uuid NOT NULL, tool_id uuid NOT NULL, balance_cents integer NOT NULL);
    CREATE TABLE api_keys (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), consumer_id uuid NOT NULL, tool_id uuid NOT NULL,
      key_hash text NOT NULL, key_prefix text NOT NULL, status text NOT NULL DEFAULT 'active', is_test_key boolean,
      ip_allowlist jsonb, last_used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE developer_api_keys (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), developer_id uuid NOT NULL, key_hash text NOT NULL,
      key_prefix text NOT NULL, label text, status text NOT NULL DEFAULT 'active', last_used_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
    );
  `)
}, 60_000)

afterAll(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await pg.close()
})

beforeEach(async () => {
  H.after.mockReset()
  sentTo.length = 0
  vi.stubEnv('RESEND_API_KEY', 'test-only')
  const reply = new Promise<Response>((resolve, reject) => {
    provider = { accept: () => resolve(Response.json({ id: 'email' })), fail: () => reject(new Error('fetch failed')) }
  })
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sentTo.push(...JSON.parse(String(init.body)).to)
    return reply
  })
  await pg.exec(`
    TRUNCATE developers, tools, consumers, consumer_tool_balances, api_keys, developer_api_keys;
    INSERT INTO developers VALUES ('${DEV}', '{}');
    INSERT INTO tools VALUES ('${TOOL}', '${DEV}', 'Demo', 'active');
    INSERT INTO consumers VALUES ('${BUYER}', 100);
  `)
})

const request = (method: string, body?: unknown) =>
  new NextRequest('https://settlegrid.ai/api/keys', {
    method,
    ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
  })
const byId = { params: Promise.resolve({ id: KEY_ID }) }

const ROUTES = [
  ['consumer key created', 'buyer@example.com', () => createConsumerKey(request('POST', { toolId: TOOL }))],
  [
    'consumer key revoked',
    'buyer@example.com',
    async () => {
      await pg.exec(`INSERT INTO api_keys (id, consumer_id, tool_id, key_hash, key_prefix)
        VALUES ('${KEY_ID}', '${BUYER}', '${TOOL}', 'hash', 'sg_live_')`)
      return revokeConsumerKey(request('DELETE'), byId)
    },
  ],
  ['publisher key created', 'dev@example.com', () => createPublisherKey(request('POST', { label: 'CI' }))],
  [
    'publisher key revoked',
    'dev@example.com',
    async () => {
      await pg.exec(`INSERT INTO developer_api_keys (id, developer_id, key_hash, key_prefix)
        VALUES ('${KEY_ID}', '${DEV}', 'hash', 'sg_pub_')`)
      return revokePublisherKey(request('DELETE'), byId)
    },
  ],
] as const

it.each(ROUTES)('%s: replies at once, and keeps the function running until the email settles', async (_name, to, run) => {
  const reply = await run()
  expect(reply.ok).toBe(true)

  expect(H.after).toHaveBeenCalledTimes(1)
  let settled = false
  const pending = H.after.mock.calls[0][0]().then(() => (settled = true))
  await vi.waitFor(() => expect(sentTo).toEqual([to]))
  await new Promise((r) => setTimeout(r, 20))
  expect(settled).toBe(false)

  provider.accept()
  await pending
})

it.each(ROUTES)('%s: an email that fails is logged and does not change the reply', async (_name, _to, run) => {
  const error = vi.spyOn(logger, 'error').mockImplementation(() => {})
  provider.fail()
  const reply = await run()
  expect(reply.ok).toBe(true)
  await vi.waitFor(() => expect(error).toHaveBeenCalledWith('email.send_error', expect.anything(), expect.any(Error)))
  error.mockRestore()
})

it('still sends when after() is not available', async () => {
  H.after.mockImplementation(() => {
    throw new Error('`after` was called outside a request scope')
  })
  provider.accept()
  expect((await ROUTES[0][2]()).status).toBe(201)
  await vi.waitFor(() => expect(sentTo).toEqual(['buyer@example.com']))
})
