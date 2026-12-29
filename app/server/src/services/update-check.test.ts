// obj 904177 — "a newer version is available" for self-hosted installs.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  checkForUpdate, getUpdateStatus, parseUpdateBranch, parseUpdateRepo, resetUpdateCheckCache,
  updateCheckEnabled, updateCommands, UPDATE_CHECK_INTERVAL_MS, type FetchLike,
} from './update-check.js'
import { __resetBuildInfoForTests } from '../lib/build-info.js'

const RUN = 'aaaaaaaaaaaa1111111111111111111111111111'

function fakeFetch(status: number, body: unknown = {}) {
  const calls: string[] = []
  const fn: FetchLike = async (url) => {
    calls.push(url)
    return { ok: status >= 200 && status < 300, status, json: async () => body }
  }
  return { fn, calls }
}

describe('parseUpdateRepo / parseUpdateBranch', () => {
  it('accepts owner/name and GitHub URLs, refuses anything else', () => {
    expect(parseUpdateRepo('Acme/OperationKit')).toBe('Acme/OperationKit')
    expect(parseUpdateRepo('https://github.com/Acme/OperationKit.git')).toBe('Acme/OperationKit')
    expect(parseUpdateRepo('git@github.com:Acme/OperationKit.git')).toBe('Acme/OperationKit')
    expect(parseUpdateRepo('https://gitlab.com/Acme/OperationKit')).toBeNull()
    expect(parseUpdateRepo('../etc/passwd')).toBeNull()
    expect(parseUpdateRepo('a/b/c')).toBeNull()
    expect(parseUpdateRepo('')).toBeNull()
    expect(parseUpdateBranch('release/1.x')).toBe('release/1.x')
    expect(parseUpdateBranch('bad branch')).toBe('main')
    expect(parseUpdateBranch(undefined)).toBe('main')
  })
})

describe('updateCommands', () => {
  it('names this install\'s own paths, and leaves the default config out', () => {
    expect(updateCommands({})).toEqual({
      update: 'sudo bash /opt/operationkit-src/install/update.sh',
      check: 'sudo bash /opt/operationkit-src/install/update.sh --check',
    })
    expect(updateCommands({ CC_DEV_OPS_SRC_DIR: '/srv/ok', CC_DEV_OPS_CONFIG: '/srv/ok/client.conf' }).update)
      .toBe('sudo bash /srv/ok/install/update.sh')
    expect(updateCommands({ CC_DEV_OPS_SRC_DIR: '/srv/ok', CC_DEV_OPS_CONFIG: '/etc/ok.conf' }).update)
      .toBe('sudo bash /srv/ok/install/update.sh --config /etc/ok.conf')
    expect(updateCommands({ CC_DEV_OPS_SRC_DIR: '/x; rm -rf /', CC_DEV_OPS_CONFIG: '$(id)' }).update)
      .toBe('sudo bash /opt/operationkit-src/install/update.sh')
  })
})

describe('updateCheckEnabled', () => {
  const db = (v: string | null) => ({ prepare: () => ({ get: () => (v === null ? undefined : { value: v }) }) }) as never
  it('is on by default, off with the setting, env wins', () => {
    expect(updateCheckEnabled(db(null), {})).toBe(true)
    expect(updateCheckEnabled(db('0'), {})).toBe(false)
    expect(updateCheckEnabled(db('0'), { CC_UPDATE_CHECK: '1' })).toBe(true)
    expect(updateCheckEnabled(db(null), { CC_UPDATE_CHECK: 'off' })).toBe(false)
  })
})

describe('checkForUpdate', () => {
  const base = { repo: 'Acme/OperationKit', branch: 'main', running: 'aaaaaaaaaaaa' }

  it('behind: counts the changes and links the steps and the change list', async () => {
    const { fn, calls } = fakeFetch(200, {
      status: 'ahead', ahead_by: 3,
      commits: [{ sha: 'b'.repeat(40) }, { sha: 'c'.repeat(40), commit: { committer: { date: '2026-12-15T10:00:00Z' } } }],
    })
    const s = await checkForUpdate({ ...base, fetchImpl: fn })
    expect(calls[0]).toBe('https://api.github.com/repos/Acme/OperationKit/compare/aaaaaaaaaaaa...main')
    expect(s.state).toBe('behind')
    expect(s.behind_by).toBe(3)
    expect(s.latest).toBe('cccccccccccc')
    expect(s.latest_date).toBe('2026-12-15T10:00:00Z')
    expect(s.steps_url).toBe('https://github.com/Acme/OperationKit/blob/main/INSTALL.md#updating')
    expect(s.changes_url).toBe('https://github.com/Acme/OperationKit/compare/aaaaaaaaaaaa...main')
    expect(s.message).toMatch(/3 changes/)
  })

  it('current: identical, or the install is ahead of the branch', async () => {
    expect((await checkForUpdate({ ...base, fetchImpl: fakeFetch(200, { status: 'identical', ahead_by: 0 }).fn })).state).toBe('current')
    expect((await checkForUpdate({ ...base, fetchImpl: fakeFetch(200, { status: 'behind', ahead_by: 0, behind_by: 2 }).fn })).state).toBe('current')
  })

  it('never says "up to date" or "update now" when it could not tell', async () => {
    for (const st of [404, 403, 429, 500]) {
      const s = await checkForUpdate({ ...base, fetchImpl: fakeFetch(st).fn })
      expect(s.state).toBe('unknown')
      expect(s.behind_by).toBe(0)
    }
    const thrown: FetchLike = async () => { throw new Error('ENOTFOUND') }
    expect((await checkForUpdate({ ...base, fetchImpl: thrown })).state).toBe('unknown')
    expect((await checkForUpdate({ ...base, fetchImpl: fakeFetch(200, { nonsense: true }).fn })).state).toBe('unknown')
    const noCommit = fakeFetch(200, { status: 'identical' })
    expect((await checkForUpdate({ ...base, running: null, fetchImpl: noCommit.fn })).state).toBe('unknown')
    expect(noCommit.calls).toHaveLength(0)
  })
})

describe('getUpdateStatus', () => {
  const saved = process.env.GIT_SHA
  beforeEach(() => { resetUpdateCheckCache(); process.env.GIT_SHA = RUN; __resetBuildInfoForTests() })
  afterEach(() => { process.env.GIT_SHA = saved; __resetBuildInfoForTests(); vi.restoreAllMocks() })

  it('off with no recorded repository or with the kill switch, and makes no call', async () => {
    const f = fakeFetch(200, { status: 'identical' })
    expect((await getUpdateStatus({ db: null, env: {}, fetchImpl: f.fn })).state).toBe('off')
    expect((await getUpdateStatus({ db: null, env: { OK_UPDATE_REPO: 'Acme/OK', CC_UPDATE_CHECK: '0' }, fetchImpl: f.fn })).state).toBe('off')
    expect(f.calls).toHaveLength(0)
  })

  it('asks GitHub at most once per interval and shares one call', async () => {
    const f = fakeFetch(200, { status: 'ahead', ahead_by: 1, commits: [{ sha: 'd'.repeat(40) }] })
    let t = 1_000_000
    const opts = { db: null, env: { OK_UPDATE_REPO: 'Acme/OK' }, fetchImpl: f.fn, now: () => t }
    const [a, b] = await Promise.all([getUpdateStatus(opts), getUpdateStatus(opts)])
    expect(a.state).toBe('behind')
    expect(b.state).toBe('behind')
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0]).toContain('/compare/aaaaaaaaaaaa...main')
    t += UPDATE_CHECK_INTERVAL_MS - 1
    await getUpdateStatus(opts)
    expect(f.calls).toHaveLength(1)
    t += 2
    await getUpdateStatus(opts)
    expect(f.calls).toHaveLength(2)
  })
})
