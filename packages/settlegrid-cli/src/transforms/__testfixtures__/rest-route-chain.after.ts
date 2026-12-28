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
    // Another route answered already: there is nothing to charge for.
    if (res.headersSent) return handler(req, res, next)
    let served: boolean | undefined
    try {
      // The call is over when the response is, not when the handler returns: it may still wait for a callback.
      await sg.wrap(() => new Promise<void>((resolve, reject) => {
        const end = (ok: boolean) => {
          served = served ?? (ok && res.statusCode < 400)
          return served ? resolve() : reject(new Error('not served'))
        }
        const passOn = (...args: unknown[]) => {
          // The handler failed, or left the request to another route: don't charge.
          end(!args[0] && res.headersSent)
          next(...args)
        }
        res.on('finish', () => end(true)).on('close', () => end(res.headersSent))
        new Promise((done) => done(handler(req, res, passOn)))
          .catch((error) => passOn(error || new Error('Rejected promise')))
      }), options)({}, { headers: { 'x-api-key': req.headers['x-api-key'] } })
    } catch (error) {
      if (served === false) return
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
