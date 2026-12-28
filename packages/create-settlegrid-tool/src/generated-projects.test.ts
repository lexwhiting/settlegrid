import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'fs-extra'
import { createServer } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { scaffold } from './scaffold.js'
import type { Template } from './types.js'

// Runs each generated project as its own process, as a developer would, and calls it.
// SettleGrid's API is replaced by a stand-in inside that process; nothing leaves the machine.

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PRICE_CENTS = 7
const KEY = `test-key-${Math.random().toString(36).slice(2)}`

const STAND_IN = `
import { appendFileSync } from 'node:fs'
globalThis.fetch = async (url, init) => {
  const { pathname } = new URL(String(url))
  if (pathname.endsWith('/validate-key')) {
    const { apiKey } = JSON.parse(init.body)
    const balanceCents = { [process.env.TEST_KEY]: 1000, 'no-credit': 0 }[apiKey]
    return Response.json(balanceCents === undefined
      ? { valid: false }
      : { valid: true, consumerId: 'c', toolId: 't', keyId: 'k', balanceCents })
  }
  if (pathname.endsWith('/meter')) {
    const { method, costCents } = JSON.parse(init.body)
    const key = new Headers(init.headers).get('x-api-key')
    appendFileSync(process.env.TEST_CHARGES, JSON.stringify({ key, method, costCents }) + '\\n')
    return Response.json({ success: true, invocationId: 'i', costCents, remainingBalanceCents: 1 })
  }
  return Response.json({})
}
`

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function generate(template: Template) {
  // Inside the package, so that the project finds the workspace's own dependencies
  const dir = await fs.mkdtemp(path.join(packageDir, '.tmp-generated-'))
  cleanups.push(() => fs.remove(dir))
  await scaffold({
    directory: 'tool', toolName: 'My Tool', toolSlug: 'my-tool', description: 'd', category: 'data',
    pricingModel: 'per-call', priceCents: PRICE_CENTS, template, deployTarget: 'none', targetDir: dir,
  })
  await fs.writeFile(path.join(dir, 'stand-in.mjs'), STAND_IN)
  const charges = path.join(dir, 'charges.jsonl')
  return {
    dir,
    args: ['--import', 'tsx', '--import', './stand-in.mjs'],
    env: { PATH: process.env.PATH ?? '', TEST_KEY: KEY, TEST_CHARGES: charges },
    charged: async () =>
      (await fs.pathExists(charges))
        ? (await fs.readFile(charges, 'utf-8')).trim().split('\n').map((line) => JSON.parse(line))
        : [],
  }
}

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const { port } = probe.address() as { port: number }
  await new Promise((resolve) => probe.close(resolve))
  return port
}

async function startHttp(project: Awaited<ReturnType<typeof generate>>): Promise<string> {
  const port = await freePort()
  const child: ChildProcess = spawn(process.execPath, [...project.args, 'src/server.ts'], {
    cwd: project.dir,
    env: { ...project.env, PORT: String(port) },
  })
  cleanups.push(() => child.kill('SIGKILL'))
  let output = ''
  child.stderr?.on('data', (chunk) => (output += chunk))
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on('data', () => resolve())
    child.on('exit', (code) => reject(new Error(`server exited with ${code}: ${output}`)))
  })
  return `http://127.0.0.1:${port}/query`
}

function post(url: string, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ query: 'hello' }),
  })
}

const ONE_CHARGE = [{ key: KEY, method: 'query', costCents: PRICE_CENTS }]

describe('generated projects', () => {
  it.each(['rest-api', 'openapi'] as const)('%s: a call with a key is answered and charged once', async (template) => {
    const project = await generate(template)
    const response = await post(await startHttp(project), { 'x-api-key': KEY })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ result: 'Response for: hello' })
    expect(await project.charged()).toEqual(ONE_CHARGE)
  }, 30_000)

  it.each(['rest-api', 'openapi'] as const)('%s: a call without a valid key gets a 401, one without credit a 402, and no charge', async (template) => {
    const project = await generate(template)
    const url = await startHttp(project)
    expect((await post(url)).status).toBe(401)
    expect((await post(url, { 'x-api-key': 'wrong' })).status).toBe(401)
    expect((await post(url, { 'x-api-key': 'no-credit' })).status).toBe(402)
    expect(await project.charged()).toEqual([])
  }, 30_000)

  it('mcp-server: a call with a key is answered and charged once, one without is refused', async () => {
    const project = await generate('mcp-server')
    const client = new Client({ name: 'test', version: '1.0.0' })
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [...project.args, 'src/server.ts'],
        cwd: project.dir,
        env: project.env,
      }),
    )
    cleanups.push(() => client.close())
    const call = (meta?: Record<string, unknown>) =>
      client.callTool({ name: 'query', arguments: { query: 'hello' }, _meta: meta })

    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['query'])
    expect((await call()).isError).toBe(true)
    expect(await project.charged()).toEqual([])

    const paid = await call({ 'settlegrid-api-key': KEY })
    expect(paid.isError).toBeFalsy()
    expect(JSON.stringify(paid.content)).toContain('Response for: hello')
    expect(await project.charged()).toEqual(ONE_CHARGE)
  }, 30_000)

  it('blank: the example in the file is answered and charged once', async () => {
    const project = await generate('blank')
    const source = await fs.readFile(path.join(project.dir, 'src/server.ts'), 'utf-8')
    const example = source.match(/^\/\/ (const result = await query\(.*)$/m)?.[1]
    expect(example).toBeDefined()
    await fs.writeFile(
      path.join(project.dir, 'src/example.ts'),
      `import { query } from './server.js'
const request = { headers: { 'x-api-key': process.env.TEST_KEY } }
${example}
console.log(JSON.stringify(result))
`,
    )
    const child = spawn(process.execPath, [...project.args, 'src/example.ts'], { cwd: project.dir, env: project.env })
    cleanups.push(() => child.kill('SIGKILL'))
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    await new Promise((resolve) => child.on('close', resolve))
    expect(output).toContain('Response for: hello world')
    expect(await project.charged()).toEqual(ONE_CHARGE)
  }, 30_000)
})
