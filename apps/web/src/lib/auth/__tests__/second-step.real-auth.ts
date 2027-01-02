/**
 * Removing a two-factor set-up, against a real Supabase Auth server with its own PostgreSQL: our route and helpers, signed
 * tokens, real codes. CI doesn't have that server, so this runs by hand, after a change to the route or to the rule:
 *
 *   git clone https://github.com/supabase/auth && (cd auth && go build -o /tmp/supabase-auth .)
 *   SUPABASE_AUTH_PROGRAM=/tmp/supabase-auth npx vitest run --config vitest.real-auth.config.ts
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { createClient } from '@supabase/supabase-js'
import { createServerClient } from '@supabase/ssr'
import { drizzle } from 'drizzle-orm/postgres-js'
import { NextRequest } from 'next/server'
import { startPostgres } from '@/test-utils/real-postgres'

const holder = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('@/lib/db', () => ({ get db() { return holder.db } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/audit', () => ({ writeAuditLog: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/rate-limit', () => ({ apiLimiter: {}, getClientIp: () => '127.0.0.1', checkRateLimit: async () => ({ success: true }) }))

import { requireConsumer, requireDeveloper } from '@/lib/middleware/auth'
import { DELETE } from '@/app/api/auth/mfa/route'

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
const secret = randomBytes(32).toString('hex')
/** A key of the project, as Supabase gives out: a token for a role. */
const keyFor = (role: string) => {
  const text = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role, aud: 'authenticated', iat: 1, exp: 4_000_000_000 })}`
  return `${text}.${createHmac('sha256', secret).update(text).digest('base64url')}`
}
/** The 6 digits that an authenticator app shows for this set-up secret now. */
function codeFor(setUpSecret: string) {
  const bits = [...setUpSecret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('')
  const time = Buffer.alloc(8)
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const mac = createHmac('sha1', Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)))).update(time).digest()
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

let postgres: Awaited<ReturnType<typeof startPostgres>>
let server: ChildProcess
let url: string
/** Requests to Supabase that get no answer. */
let failing: RegExp | undefined
/** What happens at Supabase just before this request, and whether the answer to it is lost. */
let before: { request: RegExp; run?: () => Promise<unknown>; isLost?: boolean } | undefined

beforeAll(async () => {
  const program = process.env.SUPABASE_AUTH_PROGRAM
  if (!program) throw new Error('Set SUPABASE_AUTH_PROGRAM: see the top of this file.')
  postgres = await startPostgres()
  const sql = postgres.client
  await sql.unsafe(`CREATE SCHEMA auth; CREATE ROLE supabase_auth_admin SUPERUSER LOGIN; ALTER ROLE supabase_auth_admin SET search_path = auth;
    CREATE TABLE developers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, name text, slug text, supabase_user_id text UNIQUE);
    CREATE TABLE consumers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, supabase_user_id text UNIQUE,
      stripe_customer_id text, created_at timestamptz NOT NULL DEFAULT now());`)
  holder.db = drizzle(sql)

  const port = await new Promise<number>((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address() as { port: number }
      probe.close(() => done(free))
    })
  })
  url = `http://127.0.0.1:${port}`
  const env = {
    PATH: process.env.PATH, DATABASE_URL: `postgres://supabase_auth_admin@/postgres?host=${sql.options.host[0]}&sslmode=disable`, GOTRUE_DB_DRIVER: 'postgres', DB_NAMESPACE: 'auth',
    GOTRUE_JWT_SECRET: secret, GOTRUE_JWT_EXP: '3600', GOTRUE_JWT_AUD: 'authenticated', GOTRUE_JWT_DEFAULT_GROUP_NAME: 'authenticated', GOTRUE_JWT_ADMIN_ROLES: 'service_role',
    API_EXTERNAL_URL: url, GOTRUE_SITE_URL: url, GOTRUE_API_HOST: '127.0.0.1', PORT: String(port), GOTRUE_LOG_LEVEL: 'error',
  }
  execFileSync(program, ['migrate'], { env: env as unknown as NodeJS.ProcessEnv, cwd: tmpdir(), stdio: 'pipe' })
  server = spawn(program, ['serve'], { env: env as unknown as NodeJS.ProcessEnv, cwd: tmpdir(), stdio: 'ignore' })

  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', url)
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', keyFor('anon'))
  const send = globalThis.fetch
  // A project serves this server under /auth/v1.
  vi.stubGlobal('fetch', async (to: string | URL, init?: RequestInit) => {
    const request = `${init?.method ?? 'GET'} ${String(to).replace('/auth/v1', '')}`
    const special = before?.request.test(request) ? before : undefined
    if (special) before = undefined
    await special?.run?.()
    const answer = failing?.test(request) ? undefined : await send(request.split(' ')[1], init)
    if (!answer || special?.isLost) throw new TypeError('no answer')
    return answer
  })
  await vi.waitFor(async () => expect((await send(`${url}/health`)).status).toBe(200), 20_000)
}, 60_000)
afterAll(async () => {
  server?.kill()
  await postgres?.stop()
})
beforeEach(() => void (failing = before = undefined))

/** An account with two set-ups and sessions that gave a code for the second one: the newer, which the tests remove. */
async function account() {
  const person = { email: `${randomUUID()}@example.com`, password: randomUUID() }
  const client = () => createClient(url, keyFor('anon'), { auth: { persistSession: false, autoRefreshToken: false } })
  const first = client()
  const { data } = await createClient(url, keyFor('service_role'), { auth: { persistSession: false } }).auth.admin.createUser({ ...person, email_confirm: true })
  await first.auth.signInWithPassword(person)
  await postgres.client`INSERT INTO developers (email, supabase_user_id) VALUES (${person.email}, ${data.user!.id})`
  await postgres.client`INSERT INTO consumers (email, supabase_user_id) VALUES (${person.email}, ${data.user!.id})`
  const setUps: { factorId: string; secret: string }[] = []
  for (const friendlyName of ['older', 'newer']) {
    const { data: made, error } = await first.auth.mfa.enroll({ factorType: 'totp', friendlyName })
    if (error) throw error
    setUps.push({ factorId: made.id, secret: made.totp.secret })
    const { error: refused } = await first.auth.mfa.challengeAndVerify({ factorId: made.id, code: codeFor(made.totp.secret) })
    if (refused) throw refused
  }
  const signIn = async ({ factorId, secret: setUpSecret } = setUps[1]) => {
    const supabase = client()
    await supabase.auth.signInWithPassword(person)
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code: codeFor(setUpSecret) })
    if (error) throw error
    return (await supabase.auth.getSession()).data.session!
  }
  const signedIn = [await signIn(), await signIn()]
  const names = async () => (await postgres.client`SELECT friendly_name FROM auth.mfa_factors WHERE user_id = ${data.user!.id} ORDER BY created_at`).map((f) => f.friendly_name)
  return { setUps, signIn, signedIn, names, client }
}
type Session = Awaited<ReturnType<Awaited<ReturnType<typeof account>>['signIn']>>

/** A request with the cookies that the browser has for this session. */
async function request(session: Session, factorId?: string) {
  const jar = new Map<string, string>()
  const browser = createServerClient(url, keyFor('anon'), { cookies: { getAll: () => [], setAll: (all) => all.forEach(({ name, value }) => jar.set(name, value)) } })
  await browser.auth.setSession(session)
  const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
  return new NextRequest('http://localhost/api/auth/mfa', { method: factorId ? 'DELETE' : 'GET', headers: { cookie }, body: factorId && JSON.stringify({ factorId }) })
}
/** For each of these, whether our helpers take its token. The requests are made beforehand, as by a browser that kept its cookies. */
const areSignedIn = (sent: NextRequest[]) => Promise.all(sent.map(async (one) => {
  expect(one.headers.get('cookie')).toBeTruthy()
  const answers = await Promise.all([requireDeveloper, requireConsumer].map((check) => check(one).then(() => true, () => false)))
  expect(answers[0]).toBe(answers[1])
  return answers[0]
}))

it('refuses every token from before at once, and keeps the other set-up', async () => {
  const { setUps, signIn, signedIn: [here, there], names, client } = await account()
  const before = [await request(here), await request(there)]
  expect(await areSignedIn(before)).toEqual([true, true])
  const reply = await DELETE(await request(here, setUps[1].factorId))
  expect([reply.status, reply.cookies.getAll().some((cookie) => cookie.value)]).toEqual([200, false])
  expect([await names(), await areSignedIn(before)]).toEqual([['older'], [false, false]])
  for (const session of [here, there]) expect((await client().auth.refreshSession(session)).error).not.toBeNull()
  expect(await areSignedIn([await request(await signIn(setUps[0]))])).toEqual([true])
}, 30_000)

it.each([['the sessions could not be ended', /^POST .*logout\?scope=others/, [true, true]], ['it could not be removed', /^DELETE .*factors/, [false, false]]])(
  'leaves no session of a set-up that is gone when %s, and a second try removes it', async (_case, fails, signedInAfter) => {
    const { setUps, signIn, signedIn, names } = await account()
    const before = [await request(signedIn[0]), await request(signedIn[1])]
    failing = fails
    expect((await DELETE(await request(signedIn[0], setUps[1].factorId))).status).toBe(502)
    failing = undefined
    expect([await names(), await areSignedIn(before)]).toEqual([['older', 'newer'], signedInAfter])
    const after = await request(await signIn())
    expect((await DELETE(await request(await signIn(), setUps[1].factorId))).status).toBe(200)
    expect([await names(), await areSignedIn([...before, after])]).toEqual([['older'], [false, false, false]])
  }, 30_000)

it('ends a session that gave a code for the set-up just before it was removed', async () => {
  const { setUps, signIn, signedIn: [here], names } = await account()
  let between: NextRequest | undefined
  before = { request: /^DELETE .*factors/, run: async () => { between = await request(await signIn()); expect(await areSignedIn([between])).toEqual([true]) } }
  expect((await DELETE(await request(here, setUps[1].factorId))).status).toBe(200)
  expect([await names(), await areSignedIn([between!])]).toEqual([['older'], [false]])
}, 30_000)

it('knows that the last set-up is gone if only the answer to its removal was lost', async () => {
  const { setUps, signIn, names } = await account()
  expect((await DELETE(await request(await signIn(), setUps[1].factorId))).status).toBe(200)
  const last = await signIn(setUps[0])
  const sent = await request(last)
  before = { request: /^DELETE .*factors/, isLost: true }
  expect((await DELETE(await request(last, setUps[0].factorId))).status).toBe(200)
  expect([await names(), await areSignedIn([sent])]).toEqual([[], [false]])
}, 30_000)

it('leaves the set-up of another account alone, and the sessions of both', async () => {
  const [mine, other] = [await account(), await account()]
  expect((await DELETE(await request(mine.signedIn[0], other.setUps[1].factorId))).status).toBe(404)
  expect([await other.names(), await areSignedIn([await request(mine.signedIn[0]), await request(other.signedIn[0])])]).toEqual([['older', 'newer'], [true, true]])
}, 30_000)

it('shows why the sessions end: after a removal at Supabase alone, a token with a code for the removed set-up still counts', async () => {
  const { setUps, signedIn: [here] } = await account()
  const before = await request(here)
  const supabase = createClient(url, keyFor('anon'), { auth: { persistSession: false, autoRefreshToken: false } })
  await supabase.auth.setSession(here)
  expect((await supabase.auth.mfa.unenroll({ factorId: setUps[1].factorId })).error).toBeNull()
  expect(await areSignedIn([before])).toEqual([true])
}, 30_000)
