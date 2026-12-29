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
  // Express calls a function with four parameters only after an error, and tells it by their number.
  if (handler.length > 3) return handler
  return (async (req: any, res: any, next: any) => {
    // Another billed route answered this request, and then passed it on: don't charge again.
    const charged = Symbol.for('settlegrid.charged')
    if (req[charged]) return (async () => handler(req, res, next))().catch(next)
    let served: boolean | undefined
    try {
      // The call is over when the response is, not when the handler returns: it may still wait for a callback.
      await sg.wrap(() => new Promise<void>((resolve, reject) => {
        const settle = (ok: boolean) => {
          served = served ?? (ok && res.statusCode < 400 && !req[charged])
          req[charged] = req[charged] || served
          return served ? resolve() : reject(new Error('not served'))
        }
        // The handler failed (res.sendFile() and res.render() call req.next), or left the request to another route: don't charge.
        const passOn = (...args: unknown[]) => {
          settle((!args[0] || args[0] === 'route' || args[0] === 'router') && answered)
          req.next = outerNext
          next(...args)
        }
        const outerNext = req.next
        req.next = passOn
        let answered = false // by the handler: headers alone don't count, nor what middleware sent before
        const watch = (send: any) => (...args: any[]) => {
          const [isOpen, sent] = [!res.writableEnded, send.apply(res, args)]
          answered = answered || isOpen
          return sent
        }
        Object.assign(res, { write: watch(res.write), end: watch(res.end) })
        for (const event of ['finish', 'close']) res.on(event, () => queueMicrotask(() => settle(answered)))
        new Promise((done) => done(handler(req, res, passOn))).catch((error) => passOn(error || new Error('Rejected promise')))
      }), options)({}, { headers: { 'x-api-key': req.headers['x-api-key'] } })
    } catch (error) {
      if (served === false) return
      if (res.headersSent || !(error instanceof SettleGridError)) next(error)
      else {
        // Middleware may have set these for the route's own answer.
        for (const name of ['cache-control', 'content-encoding', 'etag']) res.removeHeader(name)
        res.status(error.statusCode).json({ error: error.message })
      }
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
