/**
 * A wrapped tool replies only once the charge for the call is stored. The mock
 * server holds the /meter reply, so a charge that is not awaited fails these tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { settlegrid, settlegridMiddleware } from '../index'

const KEY = 'sg_live_charge_before_reply'
const pricing = { defaultCostCents: 1 }
let chargeCall: (reply: Response) => void
let charges = 0

beforeEach(() => {
  charges = 0
  const charged = new Promise<Response>((resolve) => (chargeCall = resolve))
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/validate-key')) {
      return Response.json({ valid: true, consumerId: 'c', toolId: 't', keyId: 'k', balanceCents: 100 })
    }
    if (url.endsWith('/meter')) {
      charges++
      return charged
    }
    return Response.json({})
  })
})
afterEach(() => {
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
  it('replies only after the charge is stored', async () => {
    let replied = false
    const reply = run().then((r) => {
      replied = true
      return r
    })
    await vi.waitFor(() => expect(charges).toBe(1))
    await new Promise((r) => setTimeout(r, 50))
    expect(replied).toBe(false)

    chargeCall(Response.json({ success: true, invocationId: 'i', costCents: 1, remainingBalanceCents: 99 }))
    expect(await reply).toBe('result')
  })

  it('still returns the result when the charge fails, and says so on stderr without the key', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    chargeCall(Response.json({ error: 'No credit' }, { status: 402 }))
    expect(await run()).toBe('result')
    expect(stderr).toHaveBeenCalledTimes(1)
    const line = String(stderr.mock.calls[0])
    expect(line).toContain('"demo"')
    expect(line).toContain('INSUFFICIENT_CREDITS')
    expect(line).not.toContain(KEY)
  })
})

it('debug mode throws when the charge fails', async () => {
  chargeCall(Response.json({ error: 'No credit' }, { status: 402 }))
  await expect(viaWrap(true)).rejects.toMatchObject({ code: 'INSUFFICIENT_CREDITS' })
})
