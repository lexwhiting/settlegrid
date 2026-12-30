/**
 * A wrapped tool replies only once SettleGrid has answered the charge for the call.
 * The mock server holds the /meter reply, so a charge that is not awaited fails here.
 * What that answer means in the database is tested in the web app, with this SDK:
 * apps/web/src/app/api/__tests__/sdk-general-credit.integration.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { settlegrid, settlegridMiddleware } from '../index'

const KEY = 'sg_live_charge_before_reply'
const UNSAFE = `bad header ${KEY}\r\n[settlegrid] forged line`
const pricing = { defaultCostCents: 1 }
let answerCharge: (answer: () => Response) => void
let charges = 0

beforeEach(() => {
  charges = 0
  const charged = new Promise<() => Response>((resolve) => (answerCharge = resolve))
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/validate-key')) {
      return Response.json({ valid: true, consumerId: 'c', toolId: 't', keyId: 'k', balanceCents: 100 })
    }
    if (url.endsWith('/meter')) {
      charges++
      return (await charged)()
    }
    return Response.json({})
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const init = (debug = false) => settlegrid.init({ toolSlug: 'demo', pricing, debug })
const viaWrap = (debug?: boolean) => init(debug).wrap(async () => 'result')({}, { headers: { 'x-api-key': KEY } })
const viaRest = () =>
  settlegridMiddleware({ toolSlug: 'demo', pricing })(
    new Request('https://tool.example/search', { headers: { 'x-api-key': KEY } }),
    () => new Response('result'),
  ).then((r) => r.text())

describe.each([
  ['sg.wrap()', viaWrap],
  ['settlegridMiddleware()', viaRest],
])('%s', (_name, run) => {
  it('replies only after the charge is confirmed', async () => {
    let replied = false
    const reply = run().then((r) => {
      replied = true
      return r
    })
    await vi.waitFor(() => expect(charges).toBe(1))
    await new Promise((r) => setTimeout(r, 50))
    expect(replied).toBe(false)

    answerCharge(() => Response.json({ success: true, invocationId: 'i', costCents: 1, remainingBalanceCents: 99 }))
    expect(await reply).toBe('result')
  })

  it('still returns the result when the charge fails, and says so on stderr without the key', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    answerCharge(() => Response.json({ error: 'No credit' }, { status: 402 }))
    expect(await run()).toBe('result')
    expect(stderr).toHaveBeenCalledTimes(1)
    const line = String(stderr.mock.calls[0])
    expect(line).toContain('"demo"')
    expect(line).toContain('INSUFFICIENT_CREDITS')
    expect(line).not.toContain(KEY)
  })

  it.each([
    ['the server', 'INVALID_KEY', () => Response.json({ error: UNSAFE }, { status: 401 })],
    [
      'fetch',
      'NETWORK_ERROR',
      () => {
        throw new TypeError(UNSAFE)
      },
    ],
  ])('logs one line with only the code when %s puts the key and line breaks in its error', async (_from, code, answer) => {
    vi.useFakeTimers()
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    answerCharge(answer)
    const reply = run()
    await vi.advanceTimersByTimeAsync(10_000) // a failed request is tried again for 7 seconds
    expect(await reply).toBe('result')
    expect(stderr.mock.calls).toEqual([[expect.stringMatching(new RegExp(`^.* was not confirmed \\(${code}\\)\\.$`))]])
    expect(String(stderr.mock.calls[0])).not.toMatch(/[\r\n]|sg_live_|forged/)
  })
})

it('debug mode throws when the charge fails', async () => {
  answerCharge(() => Response.json({ error: 'No credit' }, { status: 402 }))
  await expect(viaWrap(true)).rejects.toMatchObject({ code: 'INSUFFICIENT_CREDITS' })
})
