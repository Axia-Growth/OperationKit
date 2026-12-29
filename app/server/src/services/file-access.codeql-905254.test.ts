import { describe, it, expect, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// obj 905254 — js/path-injection: every filesystem call in file-access.ts (and
// the streams in routes/files.ts, which read `resolveFile(...).path`) now goes
// through `containedPath`. Temp folders only.
const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-codeql-905254-')))
process.env.DB_PATH = path.join(DIR, 'test.db')

const { containedPath, resolveFile, searchFiles } = await import('./file-access.js')
type Scope = import('./file-access.js').Scope

const ROOT = path.join(DIR, 'vault', 'workspaces', 'acme')
const OUTSIDE = path.join(DIR, 'outside')
fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true })
fs.mkdirSync(OUTSIDE, { recursive: true })
fs.writeFileSync(path.join(ROOT, 'docs', 'report.txt'), 'hello')
fs.writeFileSync(path.join(OUTSIDE, 'private.txt'), 'private')
fs.writeFileSync(path.join(DIR, 'vault', 'workspaces', 'acme-other.txt'), 'sibling')
fs.symlinkSync(path.join(OUTSIDE, 'private.txt'), path.join(ROOT, 'docs', 'escape.txt'))
fs.symlinkSync(OUTSIDE, path.join(ROOT, 'escape-dir'))

const scope: Scope = { isAdmin: false, entries: [{ prefix: ROOT, rootId: 'vault', workspace: 'acme' }] }

afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }))

describe('containedPath (the gate before each fs call)', () => {
  it('refuses ../ traversal, a sibling with the same name prefix, relative paths and NUL', () => {
    expect(containedPath(`${ROOT}/../../../outside/private.txt`, ROOT)).toBeNull()
    expect(containedPath(`${ROOT}/docs/../../acme-other.txt`, ROOT)).toBeNull()
    expect(containedPath(`${ROOT}-other.txt`, ROOT)).toBeNull()
    expect(containedPath('/etc/passwd', ROOT)).toBeNull()
    expect(containedPath('docs/report.txt', ROOT)).toBeNull()
    expect(containedPath(`${ROOT}/docs/report.txt\0.png`, ROOT)).toBeNull()
    expect(containedPath(undefined, ROOT)).toBeNull()
    expect(containedPath(`${ROOT}/docs/report.txt`, '')).toBeNull()
  })
  it('returns a legit path unchanged, and the root itself', () => {
    const file = path.join(ROOT, 'docs', 'report.txt')
    expect(containedPath(file, ROOT)).toBe(file)
    expect(containedPath(ROOT, ROOT)).toBe(ROOT)
    expect(containedPath(`${ROOT}/docs/../docs/report.txt`, ROOT)).toBe(file)
    expect(containedPath('/var/log/syslog', '/')).toBe('/var/log/syslog')
  })
})

describe('resolveFile (stat / read / download path)', () => {
  it('refuses traversal, an absolute path outside the scope, an escaping symlink and NUL', () => {
    expect(resolveFile(`${ROOT}/../../../outside/private.txt`, scope)).toEqual({ error: 'forbidden' })
    expect(resolveFile(path.join(OUTSIDE, 'private.txt'), scope)).toEqual({ error: 'forbidden' })
    expect(resolveFile(path.join(ROOT, 'docs', 'escape.txt'), scope)).toEqual({ error: 'forbidden' })
    expect(resolveFile(path.join(ROOT, 'escape-dir', 'private.txt'), scope)).toEqual({ error: 'forbidden' })
    expect(resolveFile(`${ROOT}/docs/report.txt\0`, scope)).toEqual({ error: 'bad_path' })
  })
  it('serves a legit file, and the path it hands to the streams is inside the scope root', () => {
    const file = path.join(ROOT, 'docs', 'report.txt')
    const r = resolveFile(`${ROOT}/docs/../docs/report.txt`, scope)
    expect('error' in r).toBe(false)
    if ('error' in r) return
    expect(r.path).toBe(file)
    expect(containedPath(r.path, ROOT)).toBe(r.path)
    expect(r.mode).toBe('raw')
    expect(r.stat.size).toBe(5)
  })
})

describe('searchFiles (walk / stat)', () => {
  it('never lists files reached through a path_prefix outside the scope or an escaping symlink', () => {
    expect(searchFiles(scope, { pathPrefix: OUTSIDE }).hits).toEqual([])
    expect(searchFiles(scope, { pathPrefix: `${ROOT}/../../../outside` }).hits).toEqual([])
    const all = searchFiles(scope, {}).hits.map(h => h.path)
    expect(all).toEqual([path.join(ROOT, 'docs', 'report.txt')])
    for (const p of all) expect(containedPath(p, ROOT)).toBe(p)
  })
  it('still finds a legit file under a legit path_prefix', () => {
    const hits = searchFiles(scope, { pathPrefix: path.join(ROOT, 'docs') }).hits
    expect(hits.map(h => h.path)).toEqual([path.join(ROOT, 'docs', 'report.txt')])
    expect(hits[0].workspace).toBe('acme')
  })
})
