import { readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'

const lockfile = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../package-lock.json'), 'utf8')) as {
  packages: Record<string, { version?: string }>
}
const versionOf = (name: string) => lockfile.packages[`node_modules/${name}`]?.version

// Next.js, its compiler and its lint rules are released together.
it('installs Next.js 15.5.31 or a later 15.5 release, with matching companions', () => {
  const next = versionOf('next')
  expect(next).toMatch(/^15\.5\.\d+$/)
  expect(Number(next!.split('.')[2])).toBeGreaterThanOrEqual(31)
  for (const name of ['@next/env', '@next/swc-linux-x64-gnu', '@next/eslint-plugin-next', 'eslint-config-next']) {
    expect([name, versionOf(name)]).toEqual([name, next])
  }
})

it('installs the image library line that this Next.js release supports', () => {
  const [major, minor, patch] = versionOf('sharp')!.split('.').map(Number)
  expect([major, minor]).toEqual([0, 35])
  expect(patch).toBeGreaterThanOrEqual(5)
})
