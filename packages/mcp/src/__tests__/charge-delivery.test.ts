/**
 * A call that the tool has answered has to be charged, or the next one refused before the
 * tool runs. SettleGrid's API is a stand-in here that charges each idempotency key once;
 * that the real route moves money once when an answer is lost, or a retry overlaps the first
 * request, is tested on a database in sdk-general-credit.integration.test.ts in the web app.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { settlegrid } from '../index'

type Answer = () => Response | Promise<Response>
const accept: Answer = () => Response.json({ success: true, invocationId: 'i', costCents: 1, remainingBalanceCents: 99 })
const status = (code: number, body = {}, headers = {}): Answer => () => Response.json({ error: 'No', ...body }, { status: code, headers })
const validKey: Answer = () => Response.json({ valid: true, consumerId: 'c', toolId: 't', keyId: 'k', balanceCents: 1e6 })

let onKeyCheck: Answer
let onCharge: Answer
let keyChecks: number
let requests: string[] // the idempotency key of each charge request
let charged: Set<string>
let answered: number

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  ;[onKeyCheck, onCharge, keyChecks, requests, charged, answered] = [validKey, accept, 0, [], new Set(), 0]
  vi.stubGlobal('fetch', async (url: string, { body, signal }: { body: string; signal: AbortSignal }) => {
    if (url.endsWith('/validate-key')) {
      keyChecks++
      return onKeyCheck()
    }
    if (!url.endsWith('/meter')) return Response.json({})
    const { idempotencyKey } = JSON.parse(body)
    requests.push(idempotencyKey)
    const aborted = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    const response = await Promise.race([onCharge(), aborted])
    if (response.ok) charged.add(idempotencyKey)
    return response
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function tool(options = {}, costCents = 1) {
  const run = settlegrid.init({ toolSlug: 'demo', pricing: { defaultCostCents: costCents }, ...options }).wrap(async () => ++answered)
  return (buyer = 'a') => run({}, { headers: { 'x-api-key': `sg_live_charge_delivery_${buyer}` } })
}
/** Runs `call` with time passing, and gives its result, or the code of its error. */
async function outcome(call: () => Promise<unknown>, seconds = 60) {
  const result = call().catch((error) => error.code)
  await vi.advanceTimersByTimeAsync(seconds * 1000)
  return result
}

it('charges every call of a burst that is larger than the SDK request limit', async () => {
  const call = tool()
  await outcome(call)
  await Promise.all(Array.from({ length: 300 }, () => call()))
  expect([answered, charged.size, requests.length]).toEqual([301, 301, 301])
})

it('charges every call that was answered while SettleGrid was down for 3 seconds', async () => {
  const call = tool()
  await outcome(call)
  onCharge = status(503)
  setTimeout(() => (onCharge = accept), 3000)
  const calls: Promise<unknown>[] = []
  for (let i = 0; i < 80; i++) {
    calls.push(call())
    await vi.advanceTimersByTimeAsync(100)
  }
  await vi.advanceTimersByTimeAsync(60_000)
  await Promise.all(calls)
  expect([answered, charged.size]).toEqual([81, 81])
})

const never: Answer = () => new Promise(() => {})
const unreachable: Answer = async () => {
  throw new TypeError('fetch failed')
}
it.each([
  ['a 429', status(429)],
  ['a 429 that asks for 3 seconds', status(429, {}, { 'retry-after': '3' })],
  ['a network error', unreachable],
  ['a timeout', never],
])('sends a charge again after %s, as the same charge', async (_name, failure) => {
  onCharge = () => {
    onCharge = accept
    return failure()
  }
  expect(await outcome(tool())).toBe(1)
  expect([requests.length, new Set(requests).size, charged.size]).toEqual([2, 1, 1])
})

it('waits as long as a 429 asks', async () => {
  onCharge = status(429, {}, { 'retry-after': '3' })
  void tool()()
  await vi.advanceTimersByTimeAsync(2900)
  expect(requests).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(200)
  expect(requests).toHaveLength(2)
})

it.each([
  ['a 429 that asks for a minute', status(429, {}, { 'retry-after': '60' }), 1],
  ['a refusal for fraud', status(429, { code: 'FRAUD_DETECTED' }), 1],
  ['too little credit', status(402), 1],
  ['a second timeout', never, 2],
  ['the fourth network error', unreachable, 4],
])('gives up after %s: the caller gets the result, and the next call is refused before the tool runs', async (_name, failure, times) => {
  const call = tool()
  onCharge = failure
  expect(await outcome(call)).toBe(1)
  expect([requests.length, charged.size]).toEqual([times, 0])

  onKeyCheck = status(429)
  expect(await outcome(call)).toBe('RATE_LIMITED')
  expect([keyChecks, answered]).toEqual([2, 1])
})

it.each([
  ['a network error', unreachable],
  ['a 429', status(429)],
])('reports a free call once, and goes on answering after %s', async (_name, failure) => {
  const call = tool({}, 0)
  onCharge = failure
  for (let i = 1; i <= 5; i++) expect(await outcome(call)).toBe(i)
  expect([requests.length, keyChecks]).toEqual([5, 1])
})

it('goes on answering other buyers after three charges that failed', async () => {
  const call = tool()
  onCharge = unreachable
  await outcome(() => Promise.all(['a', 'b', 'c'].map(call)))
  expect(requests).toHaveLength(12)
  onCharge = accept
  expect(await outcome(() => call('d'))).toBe(4)
})

it.each([
  ['stops', 'ends with a failure', [503, 429, 503, 503], 'SERVER_ERROR', 1],
  ['allows', 'ends with an answer', [503, 503, 503, 429], 2, 2],
  ['allows', 'succeeds', [503, 429, 503, 200], 2, 2],
])('the circuit breaker %s the next key check after a charge that %s: %j', async (_verb, _end, codes, expected, checks) => {
  const call = tool({ circuitBreakerThreshold: 1 })
  onCharge = () => (requests.length < 5 && codes[requests.length - 1] !== 200 ? status(codes[requests.length - 1])() : accept())
  expect(await outcome(call)).toBe(1)
  expect(requests).toHaveLength(4)
  expect(await outcome(() => call('b'), 20)).toBe(expected)
  expect(keyChecks).toBe(checks)
})

it.each([
  ['a network error', unreachable],
  ['a 503', status(503)],
  ['a 429', status(429)],
  ['a 429 that asks for 10 seconds', status(429, {}, { 'retry-after': '10' })],
])('returns the result within 10 seconds of waiting after %s, however many tries are allowed', async (_name, failure) => {
  const call = tool({ maxRetries: 10 })
  onCharge = failure
  let result: unknown
  void call().then((value) => (result = value))
  await vi.advanceTimersByTimeAsync(10_001)
  expect(result).toBe(1)
})

it('checks the key again once a charge says that the plan limit is reached', async () => {
  const call = tool()
  await outcome(call)
  onCharge = () => Response.json({ success: true, invocationId: 'i', costCents: 1, remainingBalanceCents: 98, rateLimited: true })
  expect(await outcome(call)).toBe(2)
  expect([keyChecks, charged.size]).toEqual([1, 2])

  onKeyCheck = status(429)
  expect(await outcome(call)).toBe('RATE_LIMITED')
  expect([keyChecks, answered]).toEqual([2, 2])
})

it('checks keys again after an outage, also if the first check is refused', async () => {
  const call = tool()
  onKeyCheck = status(503)
  for (let i = 0; i < 3; i++) await outcome(call, 10) // 12 failures: the circuit breaker opens
  onKeyCheck = status(401)
  expect(await outcome(call, 61)).toBe('SERVER_ERROR')
  expect(await outcome(call)).toBe('INVALID_KEY')
  onKeyCheck = validKey
  expect(await outcome(call)).toBe(1)
})
