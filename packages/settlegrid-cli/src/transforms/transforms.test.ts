import { describe, it, expect, vi } from 'vitest'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { addMcpTransform } from './add-mcp.js'
import { addLangchainTransform } from './add-langchain.js'
import { addRestTransform } from './add-rest.js'
import type { Codemod } from './runner.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, '__testfixtures__')

interface FixtureCase {
  name: string
  codemod: Codemod
  toolSlug: string
}

const FIXTURE_CASES: FixtureCase[] = [
  { name: 'mcp-basic', codemod: addMcpTransform, toolSlug: 'mcp-basic' },
  { name: 'mcp-multi-handler', codemod: addMcpTransform, toolSlug: 'mcp-multi-handler' },
  { name: 'mcp-already-wrapped', codemod: addMcpTransform, toolSlug: 'mcp-already' },
  { name: 'langchain-tool', codemod: addLangchainTransform, toolSlug: 'langchain-tool' },
  { name: 'rest-express', codemod: addRestTransform, toolSlug: 'rest-express' },
  { name: 'rest-hono', codemod: addRestTransform, toolSlug: 'rest-hono' },
  // Spec step 3 calls out "app.route(...).get" as a case the REST
  // codemod must handle. This fixture exercises the chain form
  // (`.route(path).get(handler)`) where the verb call has a single
  // handler argument and the path lives on the enclosing .route() call.
  { name: 'rest-route-chain', codemod: addRestTransform, toolSlug: 'rest-route-chain' },
]

async function readFixture(name: string, suffix: 'before' | 'after'): Promise<string> {
  return fsp.readFile(path.join(fixtures, `${name}.${suffix}.ts`), 'utf-8')
}

describe('codemod fixtures — each before file transforms to the recorded after file', () => {
  for (const c of FIXTURE_CASES) {
    it(`${c.name}: before → after matches the recorded fixture`, async () => {
      const before = await readFixture(c.name, 'before')
      const expected = await readFixture(c.name, 'after')
      const actual = c.codemod(before, {
        filename: `${c.name}.before.ts`,
        toolSlug: c.toolSlug,
      })
      expect(actual).toBe(expected)
    })
  }
})

describe('codemod idempotency — running twice produces the same output as running once', () => {
  for (const c of FIXTURE_CASES) {
    it(`${c.name}: codemod(codemod(before)) === codemod(before)`, async () => {
      const before = await readFixture(c.name, 'before')
      const once = c.codemod(before, {
        filename: `${c.name}.before.ts`,
        toolSlug: c.toolSlug,
      })
      const twice = c.codemod(once, {
        filename: `${c.name}.before.ts`,
        toolSlug: c.toolSlug,
      })
      expect(twice).toBe(once)
    })
  }

  it('mcp-already-wrapped: codemod is a no-op (before === after)', async () => {
    const before = await readFixture('mcp-already-wrapped', 'before')
    const after = addMcpTransform(before, {
      filename: 'mcp-already-wrapped.before.ts',
      toolSlug: 'mcp-already',
    })
    expect(after).toBe(before)
  })
})

describe('codemod early-return + parse-error coverage', () => {
  // Each codemod must (a) return the source unchanged when the file
  // has no matching patterns and (b) return the source unchanged when
  // the parser can't make sense of it — crashing the whole `add` run
  // because one random file has a syntax error is unacceptable.

  it('add-mcp: returns source unchanged when the file has no Server / setRequestHandler', () => {
    const src = "export const add = (a: number, b: number): number => a + b\n"
    const result = addMcpTransform(src, { filename: 'util.ts', toolSlug: 'x' })
    expect(result).toBe(src)
  })

  it('add-rest: returns source unchanged when the file has no route registrations', () => {
    const src = "import express from 'express'\nconst app = express()\napp.listen(3000)\n"
    const result = addRestTransform(src, { filename: 'noop.ts', toolSlug: 'x' })
    expect(result).toBe(src)
  })

  it('add-langchain: returns source unchanged when no class extends a LangChain tool superclass', () => {
    const src = "class NotATool { run() { return 42 } }\nexport { NotATool }\n"
    const result = addLangchainTransform(src, { filename: 'other.ts', toolSlug: 'x' })
    expect(result).toBe(src)
  })

  it('add-mcp: returns source unchanged when the parser throws on malformed TS/JS', () => {
    // Deliberately broken TS that tsx parser rejects — a stray `@`
    // outside a decorator + an unterminated template literal.
    const src = '@@@ nonsense\nconst x = `unterminated\n'
    const result = addMcpTransform(src, { filename: 'bad.ts', toolSlug: 'x' })
    expect(result).toBe(src)
  })

  it('add-rest: returns source unchanged when the parser throws on malformed TS/JS', () => {
    const src = 'const x = `unterminated\n@@@ broken\n'
    const result = addRestTransform(src, { filename: 'bad.ts', toolSlug: 'x' })
    expect(result).toBe(src)
  })

  it('add-langchain: returns source unchanged when the parser throws on malformed TS/JS', () => {
    const src = '@@@ bad\nclass X extends\n'
    const result = addLangchainTransform(src, { filename: 'bad.ts', toolSlug: 'x' })
    expect(result).toBe(src)
  })
})

describe('codemod additional pattern coverage', () => {
  // Gap-closing tests for patterns the fixtures don't cover.

  it('add-langchain: wraps the `invoke` method, not just `_call`', () => {
    // Spec step 4: wrap `_call` / `invoke`. The fixture uses _call;
    // this test locks in the invoke variant (used by newer LangChain
    // classes that extend StructuredTool via the invoke interface).
    const src = `import { Tool } from '@langchain/core/tools'
class EchoTool extends Tool {
  name = 'echo'
  description = 'echoes its input'
  async invoke(input: string): Promise<string> {
    return input
  }
}
export { EchoTool }
`
    const after = addLangchainTransform(src, {
      filename: 'echo.ts',
      toolSlug: 'echo',
    })
    expect(after).toContain("from '@settlegrid/mcp'")
    expect(after).toContain('settlegrid.init')
    expect(after).toContain('sg.wrap(')
    // The wrapped arrow must preserve the original body.
    expect(after).toContain('return input')
    // And the method key uses this.name (the class's `name = 'echo'`).
    expect(after).toContain('method: this.name')
  })

  it('add-rest: wraps the last arg when middleware sits between path and handler', () => {
    // Express / fastify common pattern: `app.get(path, auth, handler)`
    // where auth is middleware. The codemod must wrap the LAST arg
    // (handler), not the first non-path arg.
    const src = `import express from 'express'
const authMiddleware = (_req: any, _res: any, next: any) => next()
const app = express()
app.get('/admin', authMiddleware, async (req, res) => {
  res.json({ ok: true })
})
app.listen(3000)
`
    const after = addRestTransform(src, {
      filename: 'middleware.ts',
      toolSlug: 'mw-sample',
    })
    // The handler (last arg) is wrapped, the middleware is not.
    expect(after).toContain("method: 'get:/admin'")
    // authMiddleware is preserved as a plain argument (not wrapped).
    // Look for the exact substring "authMiddleware, billed(" that
    // proves middleware is still the second arg and handler is wrapped.
    expect(after).toContain('authMiddleware, billed(')
  })

  it('add-rest: reports fastify-style register-route calls, found by the same verb matcher', () => {
    // Fastify uses `fastify.get('/path', opts, handler)` (3-arg form
    // is also valid — the middle arg is a JSON-schema option bag).
    // Fastify can still fail to send what a handler returned, so the route is
    // reported and the file stays as it is.
    const onSkip = vi.fn()
    const src = `import Fastify from 'fastify'
const fastify = Fastify()
fastify.get('/ping', { schema: {} }, async (req, reply) => {
  return { pong: true }
})
fastify.listen({ port: 3000 })
`
    const after = addRestTransform(src, {
      filename: 'fastify.ts',
      toolSlug: 'fastify-sample',
      onSkip,
    })
    expect(after).toBe(src)
    expect(onSkip).toHaveBeenCalledWith('these look like routes but are not converted: get /ping (line 3)')
  })
})

describe('codemod hostile-review regression guards', () => {
  // Each `it` here guards one specific finding from the P2.3 hostile
  // review pass. Break any one of these and the relevant bug comes back.

  it('add-mcp: inserts init when only setRequestHandler is present (no visible new Server())', () => {
    // Repro for Finding 1 ("handlers wrapped without declaring sg")
    // A repo that imports `server` from another file and only
    // registers handlers here must still get `const sg = …` hoisted
    // above the first `sg.wrap(…)` reference.
    const before = `import { server } from './setup.js'
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'

server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [] }))
`
    const after = addMcpTransform(before, {
      filename: 'handlers.ts',
      toolSlug: 'impl-only',
    })
    const initIdx = after.indexOf('const sg = settlegrid.init')
    const wrapIdx = after.indexOf('sg.wrap(')
    expect(initIdx).toBeGreaterThan(-1)
    expect(wrapIdx).toBeGreaterThan(-1)
    expect(initIdx).toBeLessThan(wrapIdx)
  })

  it('add-mcp: matches `new namespace.Server()` namespace-import callees', () => {
    // Repro for Finding 7 ("MCP namespace constructors not matched").
    const before = `import * as sdk from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const server = new sdk.Server({ name: 'ns', version: '0.0.0' })
server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [] }))
`
    const after = addMcpTransform(before, {
      filename: 'ns.ts',
      toolSlug: 'ns-sample',
    })
    expect(after).toContain("from '@settlegrid/mcp'")
    expect(after).toContain('const sg = settlegrid.init')
    expect(after).toContain('sg.wrap(')
  })

  it('add-mcp: kebab-cases the method name for schemas referenced via MemberExpression', () => {
    // Repro for Finding 6 ("kebab skipped for MemberExpression schemas").
    const before = `import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import * as schemas from '@modelcontextprotocol/sdk/types.js'

const server = new Server({ name: 'mem', version: '0.0.0' })
server.setRequestHandler(schemas.CallToolRequestSchema, async () => ({ content: [] }))
`
    const after = addMcpTransform(before, {
      filename: 'mem.ts',
      toolSlug: 'mem-sample',
    })
    // Both "call-tool" kebab output and NOT the raw identifier.
    expect(after).toContain("method: 'call-tool'")
    expect(after).not.toContain("method: 'CallToolRequestSchema'")
  })

  it('add-rest: does NOT wrap non-function handler args (looksLikeFunction guard)', () => {
    // Repro for Finding 3 ("non-function handlers wrapped").
    // `app.get('/health')` is a one-arg call with a STRING argument —
    // must not be treated as a handler. Same for object-literal args.
    const before = `import express from 'express'
const app = express()
app.get('/single-arg')
app.post('/with-opts', { ignored: true })
app.listen(3000)
`
    const after = addRestTransform(before, {
      filename: 'edge.ts',
      toolSlug: 'edge',
    })
    // No sg.wrap anywhere — neither call had a real handler.
    expect(after).not.toContain('sg.wrap(')
    // And the codemod should NOT have added an init either, since we
    // never actually wrapped anything.
    expect(after).not.toContain('settlegrid.init')
  })

  it('add-rest: does NOT wrap unrelated `.get(idx)` calls on non-app receivers (no .route() ancestor)', () => {
    // Repro for Finding 4 ("chain walker falls through on non-chains").
    // An Immutable.List-style `list.get(idx)` call has a single arg
    // and callee.property='get', so naive chain logic would treat it
    // as a chain form and wrap `idx`. We must require a `.route()`
    // ancestor in the chain before wrapping.
    const before = `import { List } from 'immutable'
const list = List([1, 2, 3])
console.log(list.get(0))

// Actual real REST handler for contrast:
import express from 'express'
const app = express()
app.get('/things', async (_req, res) => res.json(list.get(0)))
app.listen(3000)
`
    const after = addRestTransform(before, {
      filename: 'mixed.ts',
      toolSlug: 'mixed',
    })
    // The real handler IS wrapped.
    expect(after).toContain("method: 'get:/things'")
    // The inner `list.get(0)` inside the wrapped handler body is
    // still there as a read (arguments[0] is the integer literal,
    // which isn't a function → it's untouched).
    expect(after).toContain('list.get(0)')
    // Count `sg.wrap(` occurrences — exactly ONE (the real route).
    const wrapCount = (after.match(/sg\.wrap\(/g) ?? []).length
    expect(wrapCount).toBe(1)
  })

  /** Converts `source` with `ROUTE` replaced, plus one certain route. Returns every method key that was added. */
  const routesIn = (source: string) => {
    const before = `import express from 'express'; const handler = () => {}\n${source.replace('ROUTE', "get('/things', handler)")}\nexpress().get('/certain', handler)`
    const reports: string[] = []
    const after = addRestTransform(before, { filename: 'app.ts', toolSlug: 'x', onSkip: (reason) => reports.push(reason) })
    return { wrapped: [...after.matchAll(/method: '(.*?)'/g)].map((match) => match[1]), reports: reports.join() }
  }

  it.each([
    // How a router is created
    'const v1 = new express.Router(); v1.ROUTE',
    "const { Router: R } = require('express'); const v1 = R(); v1.ROUTE",
    "import * as web from 'express'; const v1 = web.Router(); v1.ROUTE",
    "import { Hono as Web } from 'hono'; const v1 = new Web().basePath('/v1'); v1.ROUTE",
    'const v1 = on ? express() : express.Router(); v1.ROUTE',
    // Where it is stored
    'const app = express(); const api = app; const v1 = api; v1.ROUTE',
    'let api; if (on) { api = express() } else { api = express.Router() } api.ROUTE',
    'if (true) { var api = express() } api.ROUTE',
    'for (const x of list) { var api = express() } api.ROUTE',
    'const v1 = new Map(); if (on) { const v1 = express(); v1.ROUTE }',
    'let api = express(); function other() { let api; api = new Map() } api.ROUTE',
    // Types
    "import type { Express } from 'express'; class Routes { constructor(private web: Express) {} add() { this.web.ROUTE } }",
    'class Server { app: express.Application; constructor() { this.app = express() } start() { this.app.ROUTE } }',
    'const v1: express.Router = createRouter(); v1.ROUTE',
  ])('add-rest: converts the route in %j', (source) => {
    expect(routesIn(source)).toEqual({ wrapped: ['get:/things', 'get:/certain'], reports: '' })
  })

  it.each([
    // The path is in `.route()`, also when the chain has middleware
    ["const app = express(); app.route('/x').get(auth, handler)", ['get:/x'], ''],
    ["const app = express(); app['route']('/x').get(auth, handler)", ['get:/x'], ''],
    ["const app = express(); app.route('/x')!.get(auth, handler)", ['get:/x'], ''],
    ["const app = express(); const x = app.route('/x'); x.get(auth, handler)", ['get:/x'], ''],
    ["const app = express(); const x = app.route('/x').all(auth); x.get(handler)", ['all:/x', 'get:/x'], ''],
    ["const app = express(); app.route('/x').options(cors()).get(auth, handler)", ['get:/x'], ''],
    ["export default (app) => { app.route('/x').options(cors()).get(handler) }", [], 'get /x'],
    ["const app = express(); let x; x = app.route('/x'); x.get(auth, handler)", ['get:/x'], ''],
    ["const app = express(); (app.get as any)('/x', handler)", ['get:/x'], ''],
    ["const app = express(); (app.route as any)('/x').get(auth, handler)", ['get:/x'], ''],
    ["import { Hono } from 'hono'; const app = new Hono(); app.route('/x', other).get('/y', handler)", ['get:/y'], ''],
    ["const app = express(); app.get('/x', handler as express.RequestHandler)", ['get:/x'], ''],
    ["const app = express(); app?.get('/x', handler)", ['get:/x'], ''],
    ["export default (app) => { app.route('/x').get(auth, handler) }", [], 'get /x'],
    // Calls on a router whose handler or path isn't clear
    ["const app = express(); app.get('/x', [auth, handler])", [], 'get /x'],
    ["const app = express(); app.get('/x', run, (error, req, res, next) => {})", [], 'get /x'],
    ["const app = express(); function failed(error, req, res, next) {} app.route('/x').get(run, failed)", [], 'get /x'],
    ["import Fastify from 'fastify'; const app = Fastify(); app.get('/x', { handler })", [], 'get /x'],
    ["import Fastify from 'fastify'; const app = Fastify(); const x = { handler }; app.get('/x', x)", [], 'get /x'],
    // Fastify takes a handler, or options with the handler inside
    ["import Fastify from 'fastify'; const app = Fastify(); app.get(PATH, handler)", [], 'get (path not found)'],
    ["import Fastify from 'fastify'; const app = Fastify(); const x = { ...base, handler }; app.get('/x', x)", [], 'get /x'],
    ["import Fastify from 'fastify'; const app = Fastify(); const x = { handler }; app.get('/x', x as any)", [], 'get /x'],
    ["import Fastify from 'fastify'; import { x } from './x.js'; const app = Fastify(); app.get('/x', x)", [], 'get /x'],
    ["import Fastify from 'fastify'; import { x } from './x.js'; const app = Fastify(); app.get('/x', {}, x)", [], 'get /x'],
    ["import Fastify from 'fastify'; const app = Fastify(); app.get('/x', x); async function x() {}", [], 'get /x'],
    // `.route()` with a second argument, or with an object, returns the app
    ["import { app } from './app.js'; app.route(PREFIX, other).get('/x', handler)", [], 'get /x'],
    ["import { app } from './app.js'; app.route({ url: '/y' }).get('/x', handler)", [], 'get /x'],
    ["const app = express(); app?.route('/x').get(handler)", ['get:/x'], ''],
    ["import Router from '@koa/router'; new Router().get('user', '/x', handler)", [], 'get /x'],
    ["import Router from '@koa/router'; new Router().get('/user', '/x', handler)", [], 'get /x'],
    ["import Router from '@koa/router'; new Router().get('/user', `/${x}`, handler)", [], 'get (path not found)'],
    ["import Router from '@koa/router'; new Router().get('/user', base + '/x', handler)", [], 'get (path not found)'],
    ["import Router from '@koa/router'; const x = '/x'; new Router().get('/user', x, handler)", [], 'get (path not found)'],
    ["import Router from '@koa/router'; new Router().get('user', PATH, handler)", [], 'get (path not found)'],
    ["import Router from '@koa/router'; new Router().get('/x', auth, handler)", [], 'get /x'],
    ["const app = express(); app.get('*path', auth, handler)", ['get:*path'], ''],
    ["const app = express(); app['get']('/x', handler)", ['get:/x'], ''],
    // An addition to an imported type doesn't hide it
    [
      "import type { FastifyInstance } from 'fastify'; declare module 'fastify' { interface FastifyInstance { db: Db } } export default (app: FastifyInstance) => { app.get('/x', async () => 1) }",
      [],
      'get /x',
    ],
  ])('add-rest: converts the route in %j, or reports it', (source, keys, report) => {
    const { wrapped, reports } = routesIn(source)
    expect(wrapped).toEqual([...keys, 'get:/certain'])
    expect(reports).toBe(report && `these look like routes but are not converted: ${report} (line 2)`)
  })

  it('add-rest: converts every route of a chain', () => {
    expect(routesIn("const v1 = express().get('/a', first, last); v1.ROUTE").wrapped).toEqual(['get:/a', 'get:/things', 'get:/certain'])
    const chain = "const app = express(); const v1 = app.route('/x'); app.route('/y').get(handler).post(handler); v1.ROUTE"
    expect(routesIn(chain).wrapped).toEqual(['get:/y', 'post:/y', 'get:/things', 'get:/certain'])
  })

  it.each([
    "import axios from 'axios'; axios.ROUTE",
    "import axios from 'axios'; const instance = axios.create(); instance.ROUTE",
    "import axios from 'axios'; const server = axios; server.ROUTE",
    'const app = { get: (key, fallback) => fallback() }; app.ROUTE',
    'const cache = new Map(); const app = cache; app.ROUTE',
    "const app = express(); app.options('/things', handler); app.get('trust proxy')",
    'const app = express(); if (on) { const app = new Map(); app.ROUTE }',
  ])('add-rest: leaves %j alone', (source) => {
    expect(routesIn(source)).toEqual({ wrapped: ['get:/certain'], reports: '' })
  })

  it.each([
    // Fastify's routes are not converted, however the router is made
    "import Fastify from 'fastify'; const v1 = (await Fastify()).withTypeProvider(); v1.ROUTE",
    "import type { FastifyInstance } from 'fastify'; export default async (api: FastifyInstance) => { api.ROUTE }",
    "import Fastify from 'fastify'; const app = Fastify(); app.register(async (api) => { api.ROUTE })",
    // The router comes from elsewhere
    'export default (app) => { app.ROUTE }',
    "import { app } from './app.js'; app.ROUTE",
    "import { app as api } from '@acme/web'; api.ROUTE",
    "import { createApp } from '@acme/web'; const api = createApp(); api.ROUTE",
    "import rateLimit from 'express-rate-limit'; const app = rateLimit(); app.ROUTE",
    'const router = createRouter(); router.ROUTE',
    'const make = () => express(); const api = make(); api.ROUTE',
    'type App = express.Express; export default (app: App) => { app.ROUTE }',
    'export default (app: Map<string, unknown>) => { app.ROUTE }',
    // Settings and members of an object
    "const app = express(); const server = app.get('server'); server.ROUTE",
    'const app = express(); app.locals.server.ROUTE',
    'const services = { app: { get: (key, fallback) => fallback() } }; services.app.ROUTE',
    "const app = 'cache'; const services = { cache: new Map() }; services[app].ROUTE",
    // Something taken out of a router
    "import type { FastifyInstance } from 'fastify'; export default ({ redis }: FastifyInstance) => { redis.ROUTE }",
    "import type { FastifyInstance } from 'fastify'; const { redis }: FastifyInstance = server; redis.ROUTE",
    "import Fastify from 'fastify'; Fastify().register(async ({ redis }) => { redis.ROUTE })",
    'const api = { ...express() }; api.ROUTE',
    // A type that hides an import
    "import type { Router } from 'express'; { type Router = Map<string, unknown>; const api: Router = make(); api.ROUTE }",
    // A field without a type can be set from anywhere
    'class Server { app = express(); start() { this.app.ROUTE } }',
    'class Server { static app: express.Express; app = new Map(); start() { this.app.ROUTE } }',
    'class Server { app: express.Express; static app = new Map(); static { this.app.ROUTE } }',
    'class Server { app: express.Express; static app = new Map(); static start = () => { this.app.ROUTE } }',
    'class Server { app = express(); reset() { ({ app: this.app } = { app: new Map() }) } start() { this.app.ROUTE } }',
    // A variable that is given different values, in any order
    'let api = new Map(); api = express(); api.ROUTE',
    'let app = express(); app = { get: (key, fallback) => fallback() }; app.ROUTE',
    'let app = express(); if (on) app = new Map(); app.ROUTE',
    'let app = new Map(); for (; false; app = express()) {} app.ROUTE',
    'let app = express(); for (;;) { app.ROUTE; app = new Map() }',
    'let app = express(); const later = () => { app.ROUTE }; app = new Map()',
    'let app = express(); ({ app } = other); app.ROUTE',
    'let app = express(); for (app of others) { app.ROUTE }',
    'const a = b; const b = a; a.ROUTE',
    `let app = express(); ${Array.from({ length: 9 }, (_, i) => `const set${i} = () => { app = app.use(cors) }`).join('; ')}; app.ROUTE`,
  ])('add-rest: reports the call in %j and leaves it alone', (source) => {
    const { wrapped, reports } = routesIn(source)
    expect(wrapped).toEqual(['get:/certain'])
    expect(reports).toBe('these look like routes but are not converted: get /things (line 2)')
  })

  it.each([
    'function add(v1) { v1.get("/x", handler); app.ROUTE } add(new Map())',
    'if (on) { app.ROUTE }',
    'add(); app.ROUTE; function add() { app.get("/x", handler) }',
    "app.ROUTE\nimport './setup.js'",
    "const add = () => { app.ROUTE }; add()\nimport './setup.js'",
  ])('add-rest: declares `sg` before everything that uses it, in %j', (source) => {
    const before = `import express from 'express'\nconst app = express()\n${source.replace('ROUTE', "get('/things', handler)")}`
    const after = addRestTransform(before, { filename: 'app.js', toolSlug: 'x' })
    const run = new Function('express', 'settlegrid', 'handler', 'on', after.replace(/^import .*$/gm, ''))
    const wrap = vi.fn(() => async () => {})
    const app = { get: vi.fn() }
    run(() => app, { init: () => ({ wrap }) }, () => {}, true)
    app.get.mock.lastCall?.at(-1)({ headers: {} }, {})
    expect(wrap).toHaveBeenCalledWith(expect.any(Function), { method: 'get:/things' })
  })

  it('add-rest: converts a .ts file with a `<type>value` cast', () => expect(addRestTransform("import express from 'express'\nconst port = <string>process.env.PORT\nconst app = express()\napp.get('/things', handler)\n", { filename: 'app.ts', toolSlug: 'x' })).toContain("app.get('/things', billed(handler, {"))
  const MCP = "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'; import { CallToolRequestSchema as Call, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'; "
  const mcp = (source: string) => {
    const reports: string[] = []
    const after = addMcpTransform(`#!/usr/bin/env node\n${MCP}\n${source}`, { filename: 'a.ts', toolSlug: 'x', onSkip: (reason) => reports.push(reason) })
    return { billed: after.match(/billed\(\w+, \{\s+method: [^\n]+/g)?.map((call) => call.replace(/\s+/g, ' ')) ?? [], reports }
  }
  it.each([
    ["const a = new McpServer(info); a['registerTool']('x', {}, run)", "billed(run, { method: 'x'"], ["const NAME = 'x'; export const add = (s: McpServer) => { s!.tool(NAME, run) }", 'billed(run, { method: NAME'],
    ["export const add = (s: McpServer) => { s.tool(NAME, run) }", 'billed(run, { method: toolName'], ["export const add = (s: McpServer) => { return s.tool(tools.x.name, run) }", 'billed(run, { method: toolName'],
    ["const toolName = 1; const a = new McpServer(info); a.tool(names[i++], run)", 'billed(run, { method: toolName2'],
    ["class A { server: McpServer = new McpServer(info); init() { this.server?.tool('x', run) } }", "billed(run, { method: 'x'"], ["server.setRequestHandler(Call, run)", "billed(run, { method: 'call-tool'"],
    ["server.setRequestHandler('tools/call', run)", "billed(run, { method: 'call-tool'"],
  ])('add-mcp: bills the tool in %j', (source, billed) => expect(mcp(source)).toEqual({ billed: [billed], reports: [] }))
  it.each([
    ["server.tool('x', run)", 'tool'], ["class A extends McpServer { add() { this.tool('x', run) } }", 'tool'], ["const a = new McpServer(info); a.tool(...tool)", 'tool'], ["class A { server = new McpServer(info); init() { this.server.tool('x', run) } }", 'tool'],
    ["export const add = (s: McpServer) => s.tool(NAME, run)", 'tool'], ["const a = new McpServer(info); if (on) a.tool(tools.x.name, run)", 'tool'],
    ["const a = new McpServer(info); f(g(), a.tool(names[i++], run))", 'tool'], ["const a = new McpServer(info); a.experimental.tasks.registerToolTask('x', {}, run)", 'registerToolTask'],
    ["registered.update({ callback: run as any })", 'update'], ["registered.update({ 'callback': run })", 'update'], ["registered.update({ callback() { return { content: [] } } })", 'update'],
    ["server.setRequestHandler(z.object({ method: z.literal('tools/call') }), run)", 'setRequestHandler'], ["server.setRequestHandler(MyCallSchema, run)", 'setRequestHandler'],
    ["import { CallToolRequestSchema } from './schemas.js'; server.setRequestHandler(CallToolRequestSchema, run)", 'setRequestHandler'],
    ["const own = { CallToolRequestSchema: z.object({ method: z.literal('tools/list') }) }; server.setRequestHandler(own.CallToolRequestSchema, run)", 'setRequestHandler'], ["s.tool('x', run as any)", 'tool'],
    ["s.tool(...tool)", 'tool'], ["const a = new McpServer(info); on && a.registerTool(defs[i++].name, {}, run)", 'registerTool'],
  ])('add-mcp: lists what it does not convert in %j', (source, method) => expect(mcp(source)).toEqual({ billed: [], reports: [`these look like tools but are not converted: ${method}() (line 3)`] }))
  it.each([
    ['a tool once when its server also has a handler for all calls', "const a = new McpServer(info); a.tool('x', run)\na.server", 'x'],
    ['a call once when a second handler can run the first', 'server.setRequestHandler(Call, run)\nserver', 'call-tool'],
  ])('add-mcp: bills %s', (_what, source, method) => {
    const reports = ['these look like tools but are not converted: setRequestHandler() (line 4)']
    expect(mcp(`${source}.setRequestHandler(Call, log)`)).toEqual({ billed: [`billed(run, { method: '${method}'`], reports })
  })
  it.each([
    ["import { AsyncLocalStorage } from 'node:async_hooks'", 'a.ts', "import { AsyncLocalStorage as CallStorage } from 'node:async_hooks'"],
    ["const { AsyncLocalStorage } = require('node:async_hooks')", 'a.cjs', "const { AsyncLocalStorage: CallStorage } = require('node:async_hooks')"],
  ])('add-mcp: converts a file with its own %j', (line, filename, added) => {
    expect(addMcpTransform(`${line}\nserver.setRequestHandler('tools/call', run)\n`, { filename, toolSlug: 'x' })).toContain(added)
  })
  it('add-mcp: lists a method that is passed on', () => expect(mcp('const add = server.registerTool.bind(server)\nserver.tool.call(server, x)').reports.join()).toContain('registerTool (line 3), tool (line 4)'))
  it.each(['added.update(changes)', 'added.update({ ...changes })', 'added.update({ [key]: run })', 'added.handler = run', 'added.callback = run', "added['handler'] = run", "added['callback'] = run", 'added[key] = run', 'Object.assign(added, { handler: run })', "Reflect.set(added, 'handler', run)",
    '(added as any).handler = run', '[added.handler] = [run]', '({ run: (added as any)!.handler = log } = runs)', 'for (added.handler of runs) log()', '[...added[key]] = runs', 'const alias = added as any; alias.handler = run', 'let later; later = <any>added; later.handler = run', 'all.added.handler = run', 'const { x } = { x: added }; x.handler = run', 'let x; ({ x } = { x: added }); x.handler = run', 'Object.assign(all.added, { handler: run })', 'const set = (tool) => { tool.handler = run }', 'Object.assign(added as any, { handler: run })', '(added as any).update(changes)'])('add-mcp: lists a new handler for a tool that is billed: %s', (change) => {
    for (const cast of ['', ' as any', '!']) {
      const { billed, reports } = mcp(`const added = new McpServer(info).registerTool('x', {}, run)${cast};\n${change}; added.update({ title: 'X' }); this.handler = exports.handler = module.exports.handler = run; const view = {}; view.handler = run`)
      expect([billed.length, reports.join()]).toEqual([1, expect.stringMatching(/not converted: ((update|assign|set)\(\)|a new handler) \(line 4\)$/)])
    }
  })
  it.each(['module.exports = ADD', 'exports = module.exports = ADD', "module['exports'] = ADD", '(module as any).exports = ADD', 'const added = ADD; module.exports = added', 'let added; module.exports = added = ADD', 'on && (module.exports = ADD)', 'const add = () => { module.exports = ADD }',
    '[module.exports] = [ADD]', 'const m = module; m.exports = ADD', 'Object.assign(module, { exports: ADD })', 'module[key] = ADD', 'module.exports = setUp(ADD)'])('add-mcp: lists a new handler for a tool that is billed and exported: %s', (add) => {
    for (const change of ['module.exports.handler = run', 'exports.callback = run', 'module.exports[key] = run', 'Object.assign(module.exports, { handler: run })', "Reflect.set(exports, 'handler', run)", 'const alias = module.exports; alias.handler = run', 'module.exports.update(changes)']) {
      const { billed, reports } = mcp(`${add.replace('ADD', "new McpServer(info).registerTool('x', {}, run)")}\n${change}`)
      // If the file doesn't show what is exported, a change that doesn't name the handler isn't listed, as with any other object.
      const isListed = !/^(\[|const m|Object|module\[key)|setUp/.test(add) || !/\[key|update/.test(change)
      expect([add, change, billed.length, reports.join()]).toEqual([add, change, 1, isListed ? expect.stringMatching(/not converted: ((update|assign|set)\(\)|a new handler) \(line 4\)$/) : ''])
    }
  })
  it.each(['', 'module.exports = {}', 'module.exports = { added }', 'const app = express(); module.exports = app', 'module.exports = new Server()', 'exports.added = added; if (require.main === module) main()', "if (typeof module !== 'undefined') module.exports = {}", 'other.exports = added', 'const f = (module) => { module.exports = added }'])('add-mcp: leaves a handler that the file exports alone: %s', (source) => {
    expect(mcp(`import express from 'express'; const added = new McpServer(info).registerTool('x', {}, run); ${source}; exports.handler = module.exports.handler = run; Object.assign(module.exports, { handler: run })`).reports).toEqual([])
  })
  const RENAMED = 'these give a tool another name, but its calls stay billed under the name it was registered with: update() (line 4)'
  it.each(["added.update({ name: 'new' })", "added.update({ title: 'X', 'name': NEW })", 'added.update({ name })', '(added as any)!.update({ name: on ? a : b })', "const alias = added; alias.update({ name: 'new' })", "const rename = (tool) => tool.update({ name: 'new' })", "all.added.update({ name: 'new' })"])('add-mcp: lists a new name for a tool that is billed under its first one: %s', (change) => {
    expect(mcp(`const added = new McpServer(info).registerTool('old', {}, run);\n${change}; added.update({ title: 'X' }); ({}).update({ name: 'x' })`)).toEqual({ billed: ["billed(run, { method: 'old'"], reports: [RENAMED] })
  })
  it('add-mcp: lists a new name and a new handler in one change, each for what it does', () => {
    const { reports } = mcp("const added = new McpServer(info).registerTool('old', {}, run);\nadded.update({ name: 'new', callback: log })")
    expect(reports).toEqual(['these look like tools but are not converted: update() (line 4)', RENAMED])
  })
  it('add-mcp: leaves an update with a name alone in a file without tools', () => expect(mcp("server.setRequestHandler(Call, run); db.update({ name: 'new' })").reports).toEqual([]))
  it('add-mcp: leaves other calls alone', () => expect(mcp("server.setRequestHandler(ListToolsRequestSchema, run); hash.update(data); hash.update({ ...data }); view.handler = run; s.update({ callback: 'http://x' }); this.registerTools(server); axios.tool('x'); program.tool('x', 'text'); expect(server.registerTool).toHaveBeenCalled()")).toEqual({ billed: [], reports: [] }))
  it.each([
    ['one from itself', 'let a = {}; ' + 'a = a; '.repeat(2000)], ['two from each other', 'let a = {}, b = a; ' + 'a = b; b = a; '.repeat(1000)],
    ...[1, -1].map((order) => [`each from the one before, used in order ${order}`, 'let a = {}; ' + Array.from({ length: 2000 }, (_, i) => `let v${i} = ${i ? `v${i - 1}` : 'a'}; `).join('') + Array.from({ length: 2000 }, (_, i) => (order > 0 ? i : 1999 - i)).map((i) => `v${i}.log(v${i}); `).join('')]),
  ])('a file that sets variables many times takes seconds: %s', (_case, writes) => {
    const source = `${MCP}\n${writes}console.log(a); a.log(a); a.log(a)\n`
    const run = () => [addMcpTransform, addRestTransform].map((change) => change(source, { filename: 'a.ts', toolSlug: 'x' }) === source)
    expect(runInNewContext('run()', { run }, { timeout: 20_000 })).toEqual([true, true]) // this timeout also stops a loop
  })

  const LANGCHAIN = "import { StructuredTool, Tool as Base, DynamicStructuredTool, tool } from '@langchain/core/tools'; import * as T from '@langchain/core/tools'; "
  const langchain = (source: string) => {
    const reports: string[] = []
    const after = addLangchainTransform(LANGCHAIN + source, { filename: 'a.ts', toolSlug: 'x', onSkip: (reason) => reports.push(reason) })
    return { billed: after.match(/sg\.wrap\(/g)?.length ?? 0, reports }
  }

  it.each([
    'class A extends Base { async _call(x) { return x } }',
    'export default class extends T.StructuredTool { async invoke(x) { return x } }',
    "const A = class extends StructuredTool { #log(x) { return x } ['label']() {} [Symbol.toStringTag] = 'a'; async ['_call'](x) { const { name, limits: { max } } = this; return this.#log(x) + name + max } }",
    'class A extends Base { static invoke(x) { return new A().invoke(x) } async _call(x) { return this.http.invoke(x) + this.name } }',
    'abstract class A extends StructuredTool { abstract _call(x: any): Promise<any> }\nclass B extends A { async _call(x) { return x } }',
  ])('add-langchain: bills the tool in %j once', (source) => {
    expect(langchain(source)).toEqual({ billed: 1, reports: [] })
  })

  it.each([
    ['tool(run, { name })', 'tool() (line 1)'],
    ['new DynamicStructuredTool({ func })', 'DynamicStructuredTool() (line 1)'],
    ['class A extends DynamicStructuredTool { constructor() { super({ func }) } }', 'class A (line 1)'],
    ['class A extends Base { async _call(x) { return x ? this._call(x.slice(1)) : x } }', 'class A (line 1)'],
    ['class A extends Base { async _call(x) { return x } async invoke(x, c) { return this._call(x) } }', 'class A (line 1)'],
    ['class A extends Base { async _call(x) { return x } }\nclass B extends A { both(x) { return this._call(x) } }', 'class A (line 1)'],
    ['class A extends Base { async _call(x, r, c) { return x ? this.call(x.slice(1), c) : x } }', 'class A (line 1)'],
    ...['super.invoke(x, c)', 'super.call(x, c)', "super['invoke'](x, c)", 'this.batch([x], c)', "this[`call`](x, c)", 'this[way](x, c)', '(this as any).invoke(x, c)', 'run(this, x)']
      .map((run) => [`class A extends Base { async _call(x, r, c) { return x ? ${run} : 1 } }`, 'class A (line 1)']),
    ['class A extends Base { async _call(x, r, c) { const { invoke } = this; return x ? invoke(x, c) : 1 } }', 'class A (line 1)'],
    ['class A extends Base { async _call(x, r, c) { const { ...all } = this; return all } }', 'class A (line 1)'],
    ['class A extends Base { async _call(x) { return x } async invoke(x, c) { return super.invoke(x, c) } }', 'class A (line 1)'],
    ['class A extends Base { async _call(x) { return x } async batch(all) { return all } }', 'class A (line 1)'],
    ['class A extends Base { async _call(x) { return x } async [way](x) { return x } }', 'class A (line 1)'],
    ...["['_call']", "'_call'", '[`_call`]', "['invoke']", "['_' + 'call']"]
      .map((name) => [`class A extends Base { async _call(x) { return x } }\nclass B extends A { async ${name}(x) { return 'mine' } }`, 'class A (line 1), class B (line 2)']),
    ['abstract class A extends Base { retry(x) { return this._call(x) } }\nclass B extends A { async _call(x) { return this.retry(x) } }', 'class B (line 2)'],
    ["import { Calculator } from '@langchain/community/tools/calculator'\nclass A extends Calculator { async _call(x) { return x } }", 'class A (line 2)'],
    ['const x = 1\nexport class A extends Base { _call = async (x) => x }', 'class A (line 2)'],
    ['class A extends Base { _call = async (x) => x }', 'class A (line 1)'],
    ['class A extends Base { async *_call(x) { yield x } }', 'class A (line 1)'],
    ["import { Mine } from './mine.js'\nclass A extends Mine { async _call(x) { return x } }", 'class A (line 2)'],
    ['class A extends Base { async _call(x) { return x } }\nclass B extends A { async _call(x) { return super._call(x) } }', 'class A (line 1), class B (line 2)'],
    ['class A extends Base { async _call(x) { return x } }\nclass B extends A { async _call(x) { return 1 } }\nclass C extends A { async _call(x) { return 2 } }', 'class A (line 1), class B (line 2), class C (line 3)'],
  ])('add-langchain: lists what it does not convert in %j', (source, list) => {
    expect(langchain(source)).toEqual({ billed: 0, reports: [`these look like tools but are not converted: ${list}`] })
  })

  it("add-langchain: leaves a class alone whose parent only has the name of LangChain's", () => {
    const source = "import { Tool } from './garage.js'\nclass Hammer extends Tool { invoke(n) { return n * 2 } }\n"
    expect(addLangchainTransform(source, { filename: 'a.js', toolSlug: 'x' })).toBe(source)
  })

  it.each([['new A()._call = run', '_call'], ["A.prototype['_call'] = run", '_call'], ['new A().invoke = run', 'invoke']])('add-langchain: lists a new method for a tool that is billed: %s', (change, name) => {
    expect(langchain(`class A extends Base { async _call(x) { return x } }\n${change}; other.call = run`)).toEqual({ billed: 1, reports: [`these look like tools but are not converted: a new ${name} (line 2)`] })
  })

  it("add-langchain: leaves LangChain's other classes alone", () => {
    expect(langchain("import { LLM } from '@langchain/core/language_models/llms'\nclass A extends LLM { async _call(x) { return x } }; new A()._call = run")).toEqual({ billed: 0, reports: [] })
  })

  it("add-langchain: checks the `return` statements against the method's type", () => {
    const after = addLangchainTransform(`${LANGCHAIN}class A extends Base { async _call(x: string): Promise<[string, unknown]> { return [x, 1] } }`, { filename: 'a.ts', toolSlug: 'x' })
    expect(after).toContain('sg.wrap(async (): Promise<[string, unknown]> => {')
    const alias = addLangchainTransform(`${LANGCHAIN}class A extends Base { _call(x: string): Out { return x } }`, { filename: 'a.ts', toolSlug: 'x' })
    expect(alias).toContain('sg.wrap(async (): Promise<Awaited<Out>> => {')
  })
  it('add-rest: reports the right line in a file that starts with `#!`', () => {
    const [reports, before]: [string[], string] = [[], "#!/usr/bin/env node\nexport default (app) => app.get('/things', handler)\n"]
    expect(addRestTransform(before, { filename: 'app.js', toolSlug: 'x', onSkip: (reason) => reports.push(reason) })).toBe(before)
    expect(reports.join()).toContain('get /things (line 2)')
  })
  it('stops instead of declaring a name the file already uses', () => {
    const before = "import { Hono } from 'hono'\nconst sg = 1\nnew Hono().get('/things', handler)\n"
    expect(() => addRestTransform(before, { filename: 'app.js', toolSlug: 'x' })).toThrow('already uses the name "sg"')
    for (const own of ["import { Error } from './errors.js'", 'class Error {}', 'const { Error } = errors', 'function Error() {}', 'enum Error { a }', 'namespace Error { export const a = 1 }', "import Error = require('./errors.cjs')", 'export import Error = errors.Error']) expect(() => addRestTransform(before.replace('const sg = 1', own), { filename: 'app.ts', toolSlug: 'x' })).toThrow('has its own "Error"')
  })
  it.each([
    ['hono', addRestTransform, "import { Hono } from 'hono'\nnew Hono().get('/a', run)", 'Error Math Number'],
    ['express', addRestTransform, "import express from 'express'\nexpress().get('/a', run)", 'Array Error Infinity Object Promise Symbol console queueMicrotask'],
    ['mcp', addMcpTransform, `${MCP}\nnew McpServer(info).tool('a', run)`, 'Error String Symbol globalThis'],
  ])('leaves a file as it is that has its own of a built-in that the %s helper uses, and no other', (_name, change, source, used) => {
    const convert = (own: string[]) => change(`${source}\n${own.map((name) => `class ${name} {}`).join('\n')}`, { filename: 'a.ts', toolSlug: 'x' })
    const isUsed = (name: string) => used.split(' ').includes(name)
    for (const name of used.split(' ')) expect(() => convert([name])).toThrow(`has its own "${name}"`)
    expect(convert(Object.getOwnPropertyNames(globalThis).filter((name) => !isUsed(name) && !['undefined', 'eval'].includes(name)))).toContain('billed(')
  })

  it('add-langchain: AST idempotency ignores comments mentioning "sg.wrap("', () => {
    // Repro for Finding 8 ("textual idempotency false-positive on comments").
    // A method body whose ONLY occurrence of "sg.wrap(" is inside a
    // comment must still be wrapped. Note: recast strips comments
    // from non-commented AST output for nested subtrees, so we place
    // a // line comment inside the body with the trigger text. If
    // our idempotency check is AST-based we wrap; if it's textual
    // we don't.
    const before = `import { StructuredTool } from '@langchain/core/tools'
class SearchTool extends StructuredTool {
  name = 'search'
  description = 'search'
  schema: never = {} as never
  async _call(input: { query: string }): Promise<string> {
    // TODO: consider sg.wrap( integration later
    return 'result'
  }
}
export { SearchTool }
`
    const after = addLangchainTransform(before, {
      filename: 'comment.ts',
      toolSlug: 'comment-tool',
    })
    // The comment must not block wrapping — body now contains the
    // real `sg.wrap(...)` call.
    expect(after).toContain("from '@settlegrid/mcp'")
    expect(after).toContain('settlegrid.init')
    expect(after).toContain('sg.wrap(')
    expect(after).toContain('method: this.name')
  })
})

describe('addRestTransform — spec-literal edge cases', () => {
  // Semantic regression guards beyond the fixture comparisons, to lock
  // in two placement invariants that are easy to regress during AST
  // surgery but observably break at runtime.

  it('inserts `const sg = settlegrid.init(...)` BEFORE the first route, never after', async () => {
    // With inline `sg.wrap(...)` in each route call, init MUST be
    // declared before the first route — otherwise TDZ kicks in and
    // module load throws ReferenceError. Verified by index-of on the
    // transform output: the init declaration's character offset must
    // come before every wrapped route registration.
    const before = await readFixture('rest-route-chain', 'before')
    const after = addRestTransform(before, {
      filename: 'rest-route-chain.before.ts',
      toolSlug: 'rest-route-chain',
    })
    const initIdx = after.indexOf('const sg = settlegrid.init')
    const firstWrapIdx = after.indexOf('sg.wrap(')
    expect(initIdx).toBeGreaterThan(-1)
    expect(firstWrapIdx).toBeGreaterThan(-1)
    expect(initIdx).toBeLessThan(firstWrapIdx)
  })

  it('wraps every verb in `app.route(path).get(h).post(h)` chains with the route path as the method key', async () => {
    const before = await readFixture('rest-route-chain', 'before')
    const after = addRestTransform(before, {
      filename: 'rest-route-chain.before.ts',
      toolSlug: 'rest-route-chain',
    })
    // Three chained verbs in the fixture — expect the method key for
    // each to echo the enclosing `.route(...)` path, not '/'.
    expect(after).toContain("method: 'get:/users'")
    expect(after).toContain("method: 'post:/users'")
    expect(after).toContain("method: 'get:/items'")
  })
})
