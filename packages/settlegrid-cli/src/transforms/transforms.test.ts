import { describe, it, expect } from 'vitest'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { addMcpTransform } from './add-mcp.js'
import { addLangchainTransform } from './add-langchain.js'
import { addRestTransform } from './add-rest.js'
import type { Codemod, CodemodContext } from './runner.js'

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

  it('add-rest: handles fastify-style register-route calls via the same verb matcher', () => {
    // Fastify uses `fastify.get('/path', opts, handler)` (3-arg form
    // is also valid — the middle arg is a JSON-schema option bag).
    // We still wrap the last arg, the same way as express middleware.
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
    })
    expect(after).toContain("method: 'get:/ping'")
    expect(after).toContain('{ schema: {} }, billed(')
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
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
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
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const server = new sdk.Server({ name: 'ns', version: '0.0.0' })
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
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
server.setRequestHandler(schemas.ListToolsRequestSchema, async () => ({ tools: [] }))
`
    const after = addMcpTransform(before, {
      filename: 'mem.ts',
      toolSlug: 'mem-sample',
    })
    // Both "list-tools" kebab output and NOT the raw identifier.
    expect(after).toContain("method: 'list-tools'")
    expect(after).not.toContain("method: 'ListToolsRequestSchema'")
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

  /** How often `source` has a route after `ROUTE` is replaced and a second, certain route is added. */
  const routesIn = (source: string) => {
    const before = `import express from 'express'\n${source.replace('ROUTE', "get('/things', handler)")}\nexpress().get('/ok', handler)`
    return addRestTransform(before, { filename: 'app.ts', toolSlug: 'x' }).match(/billed\w*\(handler, \{/g)
  }

  it.each([
    'const v1 = new express.Router(); v1.ROUTE',
    "const { Router } = require('express'); const v1 = Router(); v1.ROUTE",
    "import { Hono as Web } from 'hono'; const v1 = new Web().basePath('/v1'); v1.ROUTE",
    "import Fastify from 'fastify'; const v1 = (await Fastify()).withTypeProvider(); v1.ROUTE",
    'let v1; v1 = express() as Express; v1.ROUTE',
    'const app = express(); const api = app; const v1 = api; v1.ROUTE',
    "const v1 = express().get('/a', middleware, last); v1.ROUTE",
    'const v1 = new Map(); if (on) { const v1 = express(); v1.ROUTE }',
    "import { app } from './app.js'; app.ROUTE",
    'function make() {} const app = make(); app.ROUTE',
    'export default (router) => router.ROUTE',
  ])('add-rest: finds the router in %j', (source) => expect(routesIn(source)).toHaveLength(2))

  it.each([
    "import axios from 'axios'; axios.ROUTE",
    'const app = express(); app.locals.cache.ROUTE',
    "const app = express(); app.options('/things', handler); app.get('trust proxy')",
    'const serverCache = { get: (key, fallback) => fallback() }; serverCache.ROUTE',
    'const app = { get: (key, fallback) => fallback() }; app.ROUTE',
    "import axios from 'axios'; const instance = axios.create(); instance.ROUTE",
    "import axios from 'axios'; const server = axios; server.ROUTE",
    'const cache = new Map(); const app = cache; app.ROUTE',
    "const app = express(); const cache = app.get('cache'); cache.ROUTE",
    "const app = express(); const server = app.get('server'); server.ROUTE",
    'const app = express(); if (on) { const app = new Map(); app.ROUTE }',
    'const v1 = express(); export default (v1) => v1.ROUTE',
    'const v1 = express.json(); v1.ROUTE',
    'const a = b; const b = a; a.ROUTE',
  ])('add-rest: finds no router in %j', (source) => expect(routesIn(source)).toHaveLength(1))

  it('stops instead of declaring a name the file already uses', () => {
    const before = "const sg = 1\napp.get('/things', handler)\n"
    expect(() => addRestTransform(before, { filename: 'app.js', toolSlug: 'x', frameworks: ['koa'] })).toThrow('already uses the name "sg"')
  })

  it('add-rest: leaves a file alone when it cannot tell which framework a route belongs to', () => {
    const route = "export default (app) => app.get('/things', handler)\n"
    const context: CodemodContext = { filename: 'app.js', toolSlug: 'x', frameworks: ['express', 'hono'] }
    const unknown = "can't tell which framework the route get:/things belongs to"
    expect(() => addRestTransform(route, context)).toThrow(unknown)
    expect(() => addRestTransform("import { Hono } from 'hono'\n" + route, context)).toThrow(unknown)
    expect(addRestTransform(route, { ...context, frameworks: ['hono'] })).toContain('c.req.header()')
    expect(addRestTransform(`import { Hono } from 'hono'\nconst v1 = new Hono()\n${route.replace('(app) => app', 'v1')}`, context)).toContain('c.req.header()')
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
