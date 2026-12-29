import { describe, expect, it } from 'vitest'
import type { AddressInfo } from 'node:net'
import { addRestTransform } from './add-rest.js'

// Compares the routes that `add-rest` finds in a file with those that the real
// package serves when the same file runs. Nothing leaves the machine.

type Serve = (app: never) => Promise<(path: string) => Promise<number>>

const viaPort: Serve = async (app: { listen: (port: number, host: string) => import('node:http').Server }) => {
  const server = app.listen(0, '127.0.0.1')
  await new Promise((done) => server.once('listening', done))
  const { port } = server.address() as AddressInfo
  return async (path) => {
    // `close` waits for connections that are kept open.
    const { status } = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { connection: 'close' } })
    if (path === '/last') server.close()
    return status
  }
}
const viaInject: Serve = async (app: { inject: (path: string) => Promise<{ statusCode: number }> }) => async (path) =>
  (await app.inject(path)).statusCode
const viaRequest: Serve = async (app: { request: (path: string) => Promise<Response> }) => async (path) =>
  (await app.request(path)).status

const CASES: Array<[name: string, serve: Serve, start: string, handlers: string, routes: string]> = [
  [
    'express',
    viaPort,
    'const app = express()',
    'const pass = (req, res, next) => next(); const handler = (req, res) => { res.send("ok") }',
    `app.get('/direct', pass, handler)
app.get('trust proxy')
app.set('x', 1).get('/after-set', handler)
app.route('/chain').options(pass).get(pass, handler)
const stored = app.route('/stored')
stored.get(pass, handler)
app['get']('/member', handler)
app.get('/last', handler)`,
  ],
  [
    'fastify',
    viaInject,
    'const app = Fastify()',
    'const pass = async () => {}; const handler = async () => "ok"',
    `app.get('/direct', handler)
app.get('/options', { preHandler: pass }, handler)
app.decorate('x', 1).get('/after-decorate', handler)
app.route({ method: 'POST', url: '/other', handler: pass }).get('/after-route', handler)
app.register(async (instance) => { instance.get('/plugin', handler) })
app.get('/last', handler)`,
  ],
  [
    'hono',
    viaRequest,
    'const app = new Hono()',
    'const pass = (c, next) => next(); const handler = (c) => c.text("ok")',
    `app.get('/direct', pass, handler)
app.use(pass).get('/after-use', handler)
app.route('/sub', new Hono()).get('/after-route', handler)
app.get('/first', handler).get('/second', handler)
app.get('/last', handler)`,
  ],
]
const IMPORTS: Record<string, [names: string, exported: string]> = {
  express: ['express', 'default'],
  fastify: ['Fastify', 'default'],
  hono: ['{ Hono }', 'Hono'],
}

describe('real routers', () => {
  it.each(CASES)('%s serves the routes that add-rest finds, at the same paths', async (name, serve, start, handlers, routes) => {
    const [names, exported] = IMPORTS[name]
    // `name` is a variable so that a missing package fails this test, not the whole file.
    const loaded: Promise<Record<string, unknown>> = import(/* @vite-ignore */ name)
    await expect(loaded).resolves.toHaveProperty(exported)

    const skipped: string[] = []
    const converted = addRestTransform(`import ${names} from '${name}'\n${start}\n${handlers}\n${routes}\n`, {
      filename: 'app.ts',
      toolSlug: 'x',
      onSkip: (reason) => skipped.push(reason),
    })
    const paths = [...converted.matchAll(/method: ["']get:([^"']*)["']/g)].map((match) => match[1])
    // Every path that is written in `routes`, except the ones that serve no GET request
    const written = [...routes.matchAll(/'(\/[^']*)'/g)].map((match) => match[1]).filter((path) => !['/other', '/sub'].includes(path))
    // Fastify's routes are found too, but reported instead of converted
    const reported = [...skipped.join().matchAll(/get (\/\S*)/g)].map((match) => match[1])
    expect(name === 'fastify' ? reported : paths).toEqual(written)
    expect(name === 'fastify' ? paths : skipped).toEqual([])

    const app = new Function(names.replace(/\W/g, ''), `${start}\n${handlers}\n${routes}\nreturn app`)((await loaded)[exported])
    const statusOf = await serve(app as never)
    expect(await statusOf('/not-there')).toBe(404)
    for (const path of written) expect([path, await statusOf(path)]).toEqual([path, 200])
  })
})
