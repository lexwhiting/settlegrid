import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

type Packages = Record<string, { name?: string; version?: string }>
const lockfile = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../package-lock.json'), 'utf8')) as { packages: Packages }

/** The lowest release of each package that npm may install, per major version. No other major version may be installed. */
const LOWEST: Record<string, string[]> = {
  '@modelcontextprotocol/sdk': ['1.32.0'],
  'body-parser': ['1.20.9', '2.4.0'],
  'brace-expansion': ['1.1.20', '2.1.6', '5.0.11'],
  'browserslist': ['4.28.7'],
  'cross-spawn': ['7.1.1'],
  'dompurify': ['3.5.0'],
  'fast-uri': ['3.1.9', '4.2.4'],
  'hono': ['4.12.25'],
  'ip-address': ['10.3.1'],
  'js-yaml': ['3.15.3', '4.3.3'],
  'lodash': ['4.18.1'],
  'nanoid': ['3.3.18'],
  'path-to-regexp': ['0.1.13', '8.4.0'],
  'picomatch': ['2.3.2', '4.0.4'],
  'postcss': ['8.5.18'],
  'protobufjs': ['7.6.1'],
  'proxy-addr': ['2.0.8'],
  'source-map-js': ['1.2.2'],
  'tmp': ['0.2.7'],
  'ws': ['8.23.4'],
}

/** The two versions that another package pins: Next.js its own `postcss`, and `n8n-workflow` a `lodash`, wherever npm puts it. */
const PINNED_ELSEWHERE = ['node_modules/next/node_modules/postcss 8.4.31', 'node_modules/n8n-workflow/node_modules/lodash 4.17.23', 'node_modules/lodash 4.17.23']

/** The three numbers of a release. A missing version, a prerelease and anything else that is not three numbers give null. */
const parts = (version = '') => (/^\d+\.\d+\.\d+$/.test(version) ? version.split('.').map(Number) : null)
const isSupported = (version: string | undefined, lowest: string[]) => {
  const a = parts(version)
  const b = lowest.map((floor) => parts(floor)).find((floor) => floor?.[0] === a?.[0])
  if (!a || !b) return false
  const differing = a.findIndex((part, i) => part !== b[i])
  return differing === -1 || a[differing] > b[differing]
}

/** The copies of a package, also under another name, and those among them that are not a supported release. */
function check(packages: Packages, name: string, lowest: string[]) {
  const copies = Object.entries(packages).filter(
    ([location, entry]) => (entry.name ? entry.name === name : location.endsWith(`node_modules/${name}`)) && !PINNED_ELSEWHERE.includes(`${location} ${entry.version}`),
  )
  const unsupported = copies.filter(([, { version }]) => !isSupported(version, lowest))
  return { copies: copies.length, unsupported: unsupported.map(([location, { version }]) => `${location} ${version}`) }
}

describe('the lockfile installs supported releases', () => {
  it.each(Object.entries(LOWEST))('%s', (name, lowest) => {
    const { copies, unsupported } = check(lockfile.packages, name, lowest)
    expect(copies).toBeGreaterThan(0)
    expect(unsupported).toEqual([])
  })
})

describe('the check itself', () => {
  it.each([
    ['1.2.0', true], ['1.2.1', true], ['1.10.0', true], ['3.0.5', true], ['3.1.0', true],
    ['1.1.9', false], ['1.0.0', false], ['3.0.4', false],
    ['0.9.0', false], ['2.0.0', false], ['2.9.9', false], ['4.0.0', false], [undefined, false],
  ])('with 1.2.0 and 3.0.5 as the lowest releases, %s is supported: %s', (version, isSupported) => {
    const packages = { 'node_modules/a': { version: '1.2.0' }, 'node_modules/b/node_modules/a': { version }, 'node_modules/not-a': { version: '0.1.0' } }
    expect(check(packages, 'a', ['1.2.0', '3.0.5'])).toEqual({ copies: 2, unsupported: isSupported ? [] : [`node_modules/b/node_modules/a ${version}`] })
  })

  it.each(Object.entries(LOWEST).flatMap(([name, lowest]) => lowest.map((floor) => [name, floor, lowest] as const)))('%s: takes %s, but no prerelease of it and no copy without a valid version', (name, floor, lowest) => {
    const versions = [floor, `${floor}-rc.0`, `${floor}-0`, undefined, '', 'latest', floor.slice(0, floor.lastIndexOf('.')), floor.split('.')[0], `${floor}.1`]
    const unsupported = versions.map((version) => check({ [`node_modules/${name}`]: { version } }, name, lowest).unsupported.length)
    expect(unsupported).toEqual([0, 1, 1, 1, 1, 1, 1, 1, 1])
  })

  it('finds a copy that is installed under another name', () => {
    expect(check({ 'node_modules/old-tmp': { name: 'tmp', version: '0.2.6' }, 'node_modules/tmp': { name: 'other', version: '9.9.9' } }, 'tmp', ['0.2.7'])).toEqual({ copies: 1, unsupported: ['node_modules/old-tmp 0.2.6'] })
  })

  it('leaves out a pinned copy only at the version that is pinned', () => {
    const at = (version: string) => check({ 'node_modules/lodash': { version } }, 'lodash', ['4.18.1'])
    expect([at('4.17.23'), at('4.17.22')]).toEqual([{ copies: 0, unsupported: [] }, { copies: 1, unsupported: ['node_modules/lodash 4.17.22'] }])
  })
})
