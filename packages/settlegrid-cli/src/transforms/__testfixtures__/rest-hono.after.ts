import { Hono } from 'hono'
import { serve } from '@hono/node-server'

import { SettleGridError, settlegrid } from '@settlegrid/mcp'

const sg = settlegrid.init({
  toolSlug: 'rest-hono',

  pricing: {
    defaultCostCents: 1
  }
});

// Checks the caller's API key (x-api-key header), runs the route, then charges the key. For a free route, remove billed().
function billed<H extends (...args: any[]) => any>(handler: H, options: { method: string }): H {
  return (async (c: any, next: any) => {
    const notServed = new Error('not served')
    let response: any
    try {
      return await sg.wrap(async () => {
        const early = c.finalized // middleware already set an answer: Hono drops what the handler returns
        let passedOn = false
        response = await handler(c, () => {
          passedOn = !c.finalized // it can set its answer first
          return next()
        })
        // An error, or the request was left to another route: don't charge.
        const status = Math.max(Number(response?.status) || 0, c.finalized ? c.res.status : 0)
        if (early || passedOn || c.error || !status || status >= 400) throw notServed
        return response
      }, options)({}, { headers: { 'x-api-key': c.req.header('x-api-key') } })
    } catch (error) {
      if (error === notServed) return response
      if (!(error instanceof SettleGridError)) throw error
      const { finalized } = c // middleware already set an answer: Hono keeps it unless it is replaced, headers included
      if (finalized) c.res = undefined
      const refusal = c.json({ error: error.message }, error.statusCode)
      if (finalized) c.res = refusal
      return refusal
    }
  }) as H
}

const app = new Hono()

app.get('/items', billed(async (c) => {
  return c.json({ items: [] })
}, {
  method: 'get:/items'
}))

app.post('/items', billed(async (c) => {
  return c.json({ created: true }, 201)
}, {
  method: 'post:/items'
}))

serve({ fetch: app.fetch, port: 3000 })
