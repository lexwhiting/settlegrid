/**
 * A PostgreSQL server of its own for one test file. pglite has one connection, so it can't show what two transactions do at
 * the same time. This one takes as many as the client opens, with the client that production uses.
 *
 * It runs the PostgreSQL programs of the machine, which GitHub's Ubuntu runners have. Its data is in a new temporary folder,
 * and it listens on a socket in that folder, not on the network.
 */
import { execFileSync } from 'node:child_process'
import { chownSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import postgres from 'postgres'

const text = (command: string, ...args: string[]) => execFileSync(command, args, { encoding: 'utf8' }).trim()

function findPrograms(): string {
  const installed = '/usr/lib/postgresql' // Debian and Ubuntu, a folder for each version
  const versions = existsSync(installed) ? readdirSync(installed).sort((a, b) => Number(b) - Number(a)) : []
  const found = versions.map((version) => path.join(installed, version, 'bin')).find((bin) => existsSync(path.join(bin, 'initdb')))
  try {
    return found ?? text('pg_config', '--bindir')
  } catch {
    throw new Error('This test needs the PostgreSQL server programs. On Ubuntu: sudo apt-get install postgresql')
  }
}

export async function startPostgres() {
  const programs = findPrograms()
  const folder = mkdtempSync(path.join(tmpdir(), 'pg-'))
  // PostgreSQL doesn't run as root. Where the tests do, such as in a container, it runs as its own user.
  const user = process.getuid?.() === 0 ? { uid: Number(text('id', '-u', 'postgres')), gid: Number(text('id', '-g', 'postgres')) } : {}
  if (user.uid && user.gid) chownSync(folder, user.uid, user.gid)
  const [data, log] = [path.join(folder, 'data'), path.join(folder, 'log')]
  const run = (program: string, ...args: string[]) => execFileSync(path.join(programs, program), args, { ...user, cwd: folder, stdio: 'ignore' })
  const stopServer = () => {
    try {
      run('pg_ctl', 'stop', '-D', data, '-m', 'immediate', '-w')
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  }

  run('initdb', '-D', data, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C', '--no-sync')
  try {
    run('pg_ctl', 'start', '-D', data, '-l', log, '-w', '-o', `-k ${folder} -c listen_addresses= -c fsync=off`)
  } catch (err) {
    throw new Error(`PostgreSQL did not start: ${existsSync(log) ? readFileSync(log, 'utf8') : err}`)
  }
  const client = postgres({ host: folder, user: 'postgres', database: 'postgres', max: 10, onnotice: () => {} })
  return { client, stop: () => client.end({ timeout: 5 }).finally(stopServer) }
}
