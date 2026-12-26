/**
 * obj 904890 — the app half of "bring the host's code source up to GitHub main
 * before a deploy": readDeploySource fetches GitHub into the app's own checkout
 * and reads origin/main, or refuses with a plain reason (nothing is queued then).
 */
import { describe, it, expect, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import Database from 'better-sqlite3'
import { readDeploySource, writeDeploySource, deploySourceFilePath } from './deploy-source.js'

const MAIN = '7024280db7b7' + '0'.repeat(28)
let tmp = ''
afterEach(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); tmp = '' })

function db(): Database.Database {
  const d = new Database(':memory:')
  d.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)')
  d.exec('CREATE TABLE workspace_repos (id INTEGER PRIMARY KEY, github TEXT, repo_path TEXT)')
  return d
}
const dir = () => (tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-deploy-source-')))

describe('readDeploySource (obj 904890)', () => {
  it('fetches GitHub into the app checkout, then returns origin/main and the checkout HOST path', () => {
    const d = dir()
    const calls: string[] = []
    const r = readDeploySource(db(), { userId: 1 }, {
      dir: d,
      env: { SESSION_JAIL_HOST_PATH_MAP: `${d}=/opt/operationkit/state/home/projects/cci` },
      token: () => 'tok',
      fetch: (p, t) => { calls.push(`fetch ${p} ${t ? 'with-token' : 'no-token'}`); return true },
      originMain: () => MAIN,
    })
    expect(calls).toEqual([`fetch ${d} with-token`])
    expect(r).toEqual({ ok: true, source: { target: MAIN, checkout: '/opt/operationkit/state/home/projects/cci', repo: 'your-org/operationkit' } })
  })

  it('a fetch that fails refuses: a stale origin/main would ship nothing again', () => {
    const d = dir()
    let read = 0
    const r = readDeploySource(db(), { userId: 1 }, { dir: d, token: () => null, fetch: () => false, originMain: () => { read++; return MAIN } })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.code).toBe('source_fetch_failed')
      expect(r.why).toContain('could not fetch your-org/operationkit from GitHub')
    }
    expect(read).toBe(0)
  })

  it('origin/main unreadable after the fetch, or a checkout that is not on disk, refuses', () => {
    const d = dir()
    const r1 = readDeploySource(db(), { userId: 1 }, { dir: d, token: () => null, fetch: () => true, originMain: () => '' })
    expect(r1).toMatchObject({ ok: false, code: 'source_unreadable' })
    const r2 = readDeploySource(db(), { userId: 1 }, { dir: path.join(d, 'missing'), token: () => null, fetch: () => true, originMain: () => MAIN })
    expect(r2).toMatchObject({ ok: false, code: 'source_checkout' })
  })

  it('reads origin/main from a REAL checkout after a real fetch from its origin', () => {
    const d = dir()
    const gh = path.join(d, 'github'); const co = path.join(d, 'checkout')
    const g = (cwd: string, ...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@x.test', '-c', 'init.defaultBranch=main', '-C', cwd, ...a], { encoding: 'utf8' })
    fs.mkdirSync(gh); g(gh, 'init', '-q'); g(gh, 'commit', '-q', '--allow-empty', '-m', 'one')
    g(d, 'clone', '-q', gh, co)
    g(gh, 'commit', '-q', '--allow-empty', '-m', 'two (merged after the clone)')
    const head = g(gh, 'rev-parse', 'HEAD').stdout.trim()
    const r = readDeploySource(db(), { userId: null }, { dir: co, env: {}, token: () => null })
    expect(r).toMatchObject({ ok: true, source: { target: head, checkout: co } })
  })

  it('writes the source file the host watcher reads: a sha and a path, nothing else', () => {
    const d = dir()
    writeDeploySource(d, 34, { target: MAIN, checkout: '/opt/x', repo: 'acme/private' })
    expect(JSON.parse(fs.readFileSync(deploySourceFilePath(d, 34), 'utf8'))).toEqual({ target: MAIN, checkout: '/opt/x' })
  })
})
