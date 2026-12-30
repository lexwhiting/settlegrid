import express from 'express'

import { SettleGridError, settlegrid } from '@settlegrid/mcp'

const sg = settlegrid.init({
  toolSlug: 'rest-route-chain',

  pricing: {
    defaultCostCents: 1
  }
});

// Checks the caller's API key (x-api-key header), runs the route, then charges the key. For a free route, remove billed().
function billed<H extends ((...args: any[]) => any) | any[]>(handler: H, options: { method: string }): H {
  // Express runs a list in turn, and calls a function with four parameters only after an error: bill the last of the others.
  const all = ([handler] as any).flat(Infinity)
  const run = all.filter((one: any) => one.length < 4).pop()
  if (!run) return (console.warn('SettleGrid: ' + options.method + ' is not billed, because it ends with an error handler or an empty list. Put billed() around the handler before it.'), handler)
  if (Array.isArray(handler)) return all.map((one: any) => one === run ? billed(one, options) : one)
  return (async (req: any, res: any, next: any) => {
    // Another billed route answered this request, and then passed it on: don't charge again.
    const charged = Symbol.for('settlegrid.charged')
    if (req[charged]) return (async () => run(req, res, next))().catch(next)
    let served: boolean | undefined
    try {
      // The call is over when the response is, not when the handler returns: it may still wait for a callback.
      await sg.wrap(() => new Promise<void>((resolve, reject) => {
        const settle = (ok: boolean, isFinal = true) => {
          if (isFinal || !ok) served = served ?? (ok && res.statusCode < 400 && (req[charged] ?? settle) === settle)
          if (served ?? ok) req[charged] = req[charged] ?? settle
          return served === undefined ? undefined : served ? resolve() : reject(new Error('not served'))
        }
        // The handler failed, or left the request to another route: don't charge. res.sendFile() and res.render() call req.next, which skips the rest of the route.
        const passTo = (to: any) => (...args: unknown[]) => {
          settle((!args[0] || args[0] === 'route' || args[0] === 'router') && ended, res.headersSent)
          req.next = outerNext
          to(...args)
        }
        const [outerNext, passOn] = [req.next, passTo(next)]
        req.next = passTo(outerNext)
        let [answered, ended] = [false, false] // by the handler: not headers alone, an empty write, or what middleware sent before
        const watch = (send: any, isEnd: boolean) => (...args: any[]) => {
          const [isOpen, sent] = [!res.writableEnded && !res.destroyed && !req.socket?.destroyed, send.apply(res, args)]
          if (isOpen && (isEnd || args[0].length > 0)) [answered, ended] = [true, ended || isEnd]
          return sent
        }
        Object.assign(res, { write: watch(res.write, false), end: watch(res.end, true) })
        for (const event of ['finish', 'close']) res.on(event, () => queueMicrotask(() => settle(answered)))
        new Promise((done) => done(run(req, res, passOn))).catch((error) => passOn(error || new Error('Rejected promise')))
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
