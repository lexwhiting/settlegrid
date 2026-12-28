import express from 'express'

import { SettleGridError, settlegrid } from '@settlegrid/mcp'

const sg = settlegrid.init({
  toolSlug: 'rest-route-chain',

  pricing: {
    defaultCostCents: 1
  }
});

// Checks the caller's API key (x-api-key header), runs the route, then charges the key. For a free route, remove billed().
function billed<H extends (...args: any[]) => any>(handler: H, options: { method: string }): H {
  return (async (req: any, res: any, next: any) => {
    let passedOn = false
    try {
      await sg.wrap(async () => {
        await handler(req, res, (...args: unknown[]) => {
          passedOn = true
          next(...args)
        })
        // The handler failed, or left the request to another route: don't charge.
        if (passedOn) throw new Error('passed on')
      }, options)({}, { headers: req.headers })
    } catch (error) {
      if (passedOn) return
      if (res.headersSent || !(error instanceof SettleGridError)) next(error)
      else res.status(error.statusCode).json({ error: error.message })
    }
  }) as H
}

const app = express()

app
  .route('/users')
  .get(billed(async (req, res) => {
    res.json({ users: [] })
  }, {
  method: 'get:/users'
}))
  .post(billed(async (req, res) => {
    res.status(201).json({ created: true })
  }, {
  method: 'post:/users'
}))

app.route('/items').get(billed(async (req, res) => {
  res.json({ items: [] })
}, {
  method: 'get:/items'
}))

app.listen(3000)
