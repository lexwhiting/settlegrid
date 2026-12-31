import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const lockfile = JSON.parse(readFileSync(path.resolve(__dirname, '../../../../package-lock.json'), 'utf8')) as {
  packages: Record<string, { version?: string }>
}

/** The lowest release of each package that npm may install, per major version. */
const LOWEST: Record<string, string[]> = {
  '@modelcontextprotocol/sdk': ['1.32.0'],
  'body-parser': ['1.20.9', '2.4.0'],
  'brace-expansion': ['1.1.20', '2.1.6', '5.0.11'],
  'browserslist': ['4.28.7'],
  'cross-spawn': ['7.1.1'],
  'dompurify': ['3.5.0'],
  'fast-uri': ['3.1.9'],
  'hono': ['4.12.25'],
  'ip-address': ['10.3.1'],
  'js-yaml': ['3.15.3', '4.3.3'],
  'lodash': ['4.18.1'],
  'nanoid': ['3.3.18'],
  'path-to-regexp': ['8.4.0'],
  'picomatch': ['2.3.2', '4.0.4'],
  'postcss': ['8.5.18'],
  'protobufjs': ['7.6.1'],
  'proxy-addr': ['2.0.8'],
  'source-map-js': ['1.2.2'],
  'tmp': ['0.2.7'],
  'ws': ['8.23.4'],
}

/** Copies that another package pins to one exact version. */
const PINNED_ELSEWHERE = ['node_modules/next/node_modules/postcss', 'node_modules/n8n-workflow/node_modules/lodash', 'node_modules/lodash']

const parts = (version: string) => version.split('.').map((part) => parseInt(part, 10))
const isAtLeast = (version: string, lowest: string) => {
  const [a, b] = [parts(version), parts(lowest)]
  const differing = a.findIndex((part, i) => part !== b[i])
  return differing === -1 || a[differing] > b[differing]
}

describe('the lockfile installs supported releases', () => {
  it.each(Object.entries(LOWEST))('%s', (name, lowest) => {
    const copies = Object.entries(lockfile.packages).filter(
      ([location]) => location.endsWith(`node_modules/${name}`) && !PINNED_ELSEWHERE.includes(location),
    )
    expect(copies.length).toBeGreaterThan(0)
    const tooOld = copies.flatMap(([location, { version }]) => {
      const floor = lowest.find((candidate) => parts(candidate)[0] === parts(version!)[0])
      return floor && !isAtLeast(version!, floor) ? [`${location} ${version}`] : []
    })
    expect(tooOld).toEqual([])
  })
})
