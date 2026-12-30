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
  // Express runs a list in turn, and calls a function with four parameters only after an error: bill the last of the others.
  const list: any = Array.isArray(handler) && handler
  if (list) return list.flat(Infinity).map((one: any, _at: number, all: any[]) => one === all.filter((other) => other.length < 4).pop() ? billed(one, options) : one)
  if (handler.length > 3) return (console.warn('SettleGrid: ' + options.method + ' is not billed, because it ends with an error handler. Put billed() around the handler before it.'), handler)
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
          settle((!args[0] || args[0] === 'route' || args[0] === 'router') && ended)
          req.next = outerNext
          next(...args)
        }
        const outerNext = req.next
        req.next = passOn
        let [answered, ended] = [false, false] // by the handler: not headers alone, an empty write, or what middleware sent before
        const watch = (send: any, isEnd: boolean) => (...args: any[]) => {
          const [isOpen, sent] = [!res.writableEnded && !res.destroyed && !req.socket?.destroyed, send.apply(res, args)]
          if (isOpen && (isEnd || args[0].length > 0)) [answered, ended] = [true, ended || isEnd]
          return sent
        }
        Object.assign(res, { write: watch(res.write, false), end: watch(res.end, true) })
        for (const event of ['finish', 'close']) res.on(event, () => queueMicrotask(() => settle(answered)))
        new Promise((done) => done(handler(req, res, passOn))).catch((error) => passOn(error || new Error('Rejected promise')))
      }), options)({}, { headers: { 'x-api-key': req.headers['x-api-key'] } })
    } catch (error) {
      if (served === false) return
      if (res.headersSent || !(error instanceof SettleGridError)) next(error)
      else {
        // Middleware may have set these for the route's own answer.
        for (const name of res.getHeaderNames()) if (/^(.*cache-control|surrogate-control|content-(?!security).*|etag|expires|last-modified|trailer|transfer-encoding)$/.test(name)) res.removeHeader(name)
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
