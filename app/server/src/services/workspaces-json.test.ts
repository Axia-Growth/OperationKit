// upsertWorkspacesJsonProject hardening (obj 902541): trailing-slash trim without
// the quadratic `/\/+$/` (js/polynomial-redos) and a workspace lookup that can
// never reach Object.prototype (js/prototype-polluting-assignment).
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { stripTrailingSlashes, upsertWorkspacesJsonProject } from './workspaces-json.js'

let dir: string
let file: string
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'))

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-json-'))
  file = path.join(dir, 'workspaces.json')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('stripTrailingSlashes', () => {
  it('matches the old replace(/\\/+$/, "")', () => {
    for (const s of ['', '/', '///', '/a', '/a/', '/a///', 'a/b//c//', '/a/ ', '//a//b']) {
      expect(stripTrailingSlashes(s), JSON.stringify(s)).toBe(s.replace(/\/+$/, ''))
    }
  })

  it('stays linear on many slashes followed by a non-slash (ReDoS input)', () => {
    const t0 = performance.now()
    expect(stripTrailingSlashes('/'.repeat(200_000) + 'x')).toHaveLength(200_001)
    expect(stripTrailingSlashes('/a' + '/'.repeat(200_000))).toBe('/a')
    expect(performance.now() - t0).toBeLessThan(200)
  })
})

describe('upsertWorkspacesJsonProject', () => {
  it('creates, adds, updates and leaves unchanged as before (trailing slashes trimmed)', () => {
    expect(upsertWorkspacesJsonProject({ workspace: 'acme', name: 'web', repoPath: ' /srv/web/// ' }, file)).toBe('created')
    expect(read()).toEqual({ workspaces: { acme: { projects: [{ name: 'web', path: '/srv/web' }] } } })
    expect(upsertWorkspacesJsonProject({ workspace: 'acme', name: 'api', repoPath: '/srv/api' }, file)).toBe('added')
    expect(upsertWorkspacesJsonProject({ workspace: 'acme', name: 'api', repoPath: '/srv/api2/' }, file)).toBe('updated')
    expect(upsertWorkspacesJsonProject({ workspace: 'acme', name: 'api', repoPath: '/srv/api2' }, file)).toBe('unchanged')
    expect(upsertWorkspacesJsonProject({ workspace: 'acme', name: 'x', repoPath: 'relative/path' }, file)).toBe('skipped')
  })

  it('fills a null workspace entry like before', () => {
    fs.writeFileSync(file, JSON.stringify({ workspaces: { acme: null } }))
    expect(upsertWorkspacesJsonProject({ workspace: 'acme', name: 'web', repoPath: '/srv/web' }, file)).toBe('added')
    expect(read().workspaces.acme).toEqual({ projects: [{ name: 'web', path: '/srv/web' }] })
  })

  it('refuses __proto__ and never pollutes Object.prototype', () => {
    expect(upsertWorkspacesJsonProject({ workspace: '__proto__', name: 'evil', repoPath: '/x' }, file)).toBe('skipped')
    fs.writeFileSync(file, '{"workspaces":{"__proto__":{"projects":[]}}}')
    expect(upsertWorkspacesJsonProject({ workspace: '__proto__', name: 'evil', repoPath: '/x' }, file)).toBe('skipped')
    expect(({} as Record<string, unknown>).projects).toBeUndefined()
    expect(Object.prototype).not.toHaveProperty('projects')
  })

  it('treats an inherited name like `constructor` as a new own workspace', () => {
    expect(upsertWorkspacesJsonProject({ workspace: 'constructor', name: 'web', repoPath: '/srv/web' }, file)).toBe('created')
    expect((Object as unknown as Record<string, unknown>).projects).toBeUndefined()
    expect(read().workspaces.constructor).toEqual({ projects: [{ name: 'web', path: '/srv/web' }] })
  })
})
