/**
 * Every package the SDK source imports (including `import type`) must be
 * declared in this package's package.json (dependencies, peerDependencies or
 * devDependencies). Otherwise a clean install of just this workspace, which is
 * what the publish workflow does, cannot build the type declarations (TS2307),
 * even though a monorepo install with hoisted packages from other workspaces
 * builds fine.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join, resolve } from 'node:path'

const PKG_DIR = resolve(__dirname, '..', '..')
const SRC = join(PKG_DIR, 'src')
const pkg = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8')) as {
  name: string
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name !== '__tests__') out.push(...sourceFiles(p))
    } else if (name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(name)) {
      out.push(p)
    }
  }
  return out
}

/** Strip block and line comments so JSDoc examples are not counted as imports. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

function packageName(spec: string): string {
  const parts = spec.split('/')
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

const IMPORT_RE = /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g

describe('package manifest', () => {
  it('declares every package the source imports (type-only imports included)', () => {
    const declared = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ])
    const builtins = new Set(builtinModules)
    const missing = new Set<string>()
    for (const file of sourceFiles(SRC)) {
      const code = stripComments(readFileSync(file, 'utf8'))
      for (const m of code.matchAll(IMPORT_RE)) {
        const spec = m[1] ?? m[2] ?? m[3]
        if (!spec || spec.startsWith('.') || spec.startsWith('node:')) continue
        const name = packageName(spec)
        if (builtins.has(name) || name === pkg.name || declared.has(name)) continue
        missing.add(name)
      }
    }
    expect([...missing].sort()).toEqual([])
  })

  it('stripe is an optional peer: only the Stripe rail types need it', () => {
    const meta = (pkg as { peerDependenciesMeta?: Record<string, { optional?: boolean }> }).peerDependenciesMeta ?? {}
    expect(pkg.peerDependencies?.stripe).toBeDefined()
    expect(meta.stripe?.optional).toBe(true)
    expect(pkg.dependencies?.stripe).toBeUndefined()
  })
})
