import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Objective } from '@operationkit/shared'
import { DELIVERY_REASONS, type DeliveryPipeline, type DeliveryStep } from '../../../shared/delivery-status.js'

// Shipping pipeline (L-27 B6, obj 902857): PR merged → Public repo synced → Live
// on server. Every step state from every source, with the sources faked at
// their edges (gh, git, the live commit) and a real database underneath.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-delivery-status-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')

const { getDb, initDb } = await import('../db/index.js')
const { buildCardDelivery, resetDeliveryCache, syncCheckOf, toIso, SYNC_CHECK_NAME, DEPLOY_RUNNING_MAX_MS } = await import('./delivery-status.js')
const { liveContainsCommit } = await import('./deploy-waiting.js')
type Deps = NonNullable<Parameters<typeof buildCardDelivery>[2]>

const PRIVATE = 'acme/app'
const PUBLIC = 'acme/app-public'
/** Commit ids are built at run time so no long literal sits in this file. */
const sha = (c: string) => c.repeat(40)
// Private history, oldest first. The card's merge commit is M.
const OLD = sha('1')
const M = sha('2')
const NEWER = sha('3')
const NEWEST = sha('4')
const PRIVATE_ORDER = [OLD, M, NEWER, NEWEST]
// Public history: separate commits, each naming the private commit it was built from.
const PUB_OLD = sha('a')
const PUB_NEW = sha('b')
const PUB_PR_HEAD = sha('c')
const T0 = Date.parse('2026-12-10T10:00:00Z')
const MERGED_AT = '2026-12-10T08:00:00Z'

interface World {
  /** `gh pr view` on the private repo: a reply or an Error. */
  pr: unknown
  /** Private commits GitHub's compare knows (null = compare cannot be read). */
  compare: string[] | null
  /** Private commits the local checkout knows (null = no checkout). */
  local: string[] | null
  shallow: boolean
  live: string | null
  /** Public main: [public sha, date, upstream private sha | null] newest first; null = unreadable. */
  publicMain: Array<[string, string, string | null]> | null
  /** History of a public commit the server may run, keyed by sha prefix. */
  publicAt: Record<string, Array<[string, string, string | null]>>
  /** The open sync PR: [number, head sha, upstream] ; null = none; undefined = unreadable. */
  syncPr: [number, string, string | null] | null | undefined
  publicRepo: string
  ownRepos: string[]
  hasPublicCred: boolean
  calls: string[]
}

let w: World

function freshWorld(): World {
  return {
    pr: { state: 'MERGED', mergedAt: MERGED_AT, mergeCommit: { oid: M }, statusCheckRollup: [{ name: SYNC_CHECK_NAME, status: 'COMPLETED', conclusion: 'SUCCESS' }] },
    compare: null,
    local: PRIVATE_ORDER,
    shallow: false,
    live: OLD.slice(0, 12),
    publicMain: [[PUB_OLD, '2026-12-09T00:00:00Z', OLD]],
    publicAt: {},
    syncPr: null,
    publicRepo: PUBLIC,
    ownRepos: [PRIVATE],
    hasPublicCred: true,
    calls: [],
  }
}

const full = (list: string[], s: string) => list.find(x => x.startsWith(s.replace(/\^\{commit\}$/, ''))) ?? null

function deps(over: Partial<Deps> = {}): Deps {
  const commitLines = (rows: Array<[string, string, string | null]>) =>
    rows.map(([, date, up]) => JSON.stringify({ date, message: up ? `chore: sync from upstream (gated)\n\nUpstream-Commit: ${up}\n` : 'docs: readme' })).join('\n')
  return {
    now: () => T0,
    ownRepos: () => w.ownRepos,
    publicRepo: () => w.publicRepo,
    liveCommit: () => w.live,
    git: w.local == null ? null : (args) => {
      const known = w.local!
      if (args[0] === 'rev-parse' && args[1] === '--verify') return { code: full(known, args[3]) ? 0 : 1, out: '' }
      if (args[0] === 'rev-parse' && args[1] === '--is-shallow-repository') return { code: 0, out: String(w.shallow) }
      if (args[0] === 'merge-base') {
        const a = full(known, args[2]); const b = full(known, args[3])
        if (!a || !b) return { code: 128, out: '' }
        return { code: PRIVATE_ORDER.indexOf(a) <= PRIVATE_ORDER.indexOf(b) ? 0 : 1, out: '' }
      }
      if (args[0] === 'log') return { code: 0, out: `${M}\x1fShip the thing (#7)` }
      return { code: 1, out: '' }
    },
    privateExec: () => async (_file, args) => {
      w.calls.push(`private:${args.slice(0, 2).join(' ')}`)
      if (args[0] === 'pr' && args[1] === 'view') {
        if (w.pr instanceof Error) throw w.pr
        return JSON.stringify(w.pr)
      }
      const cmp = /^repos\/acme\/app\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)$/.exec(args[1] ?? '')
      if (args[0] === 'api' && cmp) {
        if (!w.compare) throw new Error('gh: HTTP 502')
        const a = full(w.compare, cmp[1]); const b = full(w.compare, cmp[2])
        if (!a || !b) throw new Error('gh: Not Found (HTTP 404)')
        const ia = PRIVATE_ORDER.indexOf(a); const ib = PRIVATE_ORDER.indexOf(b)
        return ia === ib ? 'identical' : ia < ib ? 'ahead' : 'behind'
      }
      const one = /^repos\/acme\/app\/commits\/([0-9a-f]+)$/.exec(args[1] ?? '')
      if (args[0] === 'api' && one) {
        const f = w.compare ? full(w.compare, one[1]) : null
        if (!f) throw new Error('gh: Not Found (HTTP 404)')
        return f
      }
      throw new Error(`unexpected gh ${args.join(' ')}`)
    },
    publicExec: () => (!w.hasPublicCred ? null : async (_file, args) => {
      w.calls.push(`public:${args.slice(0, 2).join(' ')}`)
      const list = /^repos\/acme\/app-public\/commits\?sha=([^&]+)&/.exec(args[1] ?? '')
      if (args[0] === 'api' && list) {
        if (list[1] === 'main') {
          if (!w.publicMain) throw new Error('gh: HTTP 503')
          return commitLines(w.publicMain)
        }
        const at = Object.entries(w.publicAt).find(([k]) => k.startsWith(list[1]) || list[1].startsWith(k))
        if (!at) throw new Error('gh: Not Found (HTTP 404)')
        return commitLines(at[1])
      }
      if (args[0] === 'pr' && args[1] === 'list') {
        if (w.syncPr === undefined) throw new Error('gh: HTTP 503')
        return JSON.stringify(w.syncPr ? [{ number: w.syncPr[0], headRefOid: w.syncPr[1] }] : [])
      }
      const head = /^repos\/acme\/app-public\/commits\/([0-9a-f]+)$/.exec(args[1] ?? '')
      if (args[0] === 'api' && head && w.syncPr) return w.syncPr[2] ? `chore: sync\n\nUpstream-Commit: ${w.syncPr[2]}\n` : 'chore: sync'
      throw new Error(`unexpected gh ${args.join(' ')}`)
    }),
    ...over,
  }
}

let nextPr = 7
function card(opts: { pr?: number | null; repo?: string; state?: string } = {}): Objective {
  const db = getDb()
  const id = Number(db.prepare("INSERT INTO objectives (title, workspace, status) VALUES ('Ship the thing', 'ws-a', 'done')").run().lastInsertRowid)
  if (opts.pr !== null) {
    const n = opts.pr ?? nextPr
    const repo = opts.repo ?? PRIVATE
    db.prepare('INSERT INTO objective_prs (objective_id, repo, pr_number, pr_url, title, state) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, repo, n, `https://github.com/${repo}/pull/${n}`, 'Ship the thing', opts.state ?? 'merged')
  }
  return db.prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Objective
}

const by = (p: DeliveryPipeline | null, key: DeliveryStep['key']) => p!.steps.find(s => s.key === key)!
const states = (p: DeliveryPipeline | null) => p!.steps.map(s => `${s.key}:${s.state}${s.reason ? `(${s.reason})` : ''}`)
const run = (c: Objective, over: Partial<Deps> = {}) => buildCardDelivery(getDb(), c, deps(over))

beforeAll(() => { initDb() })
beforeEach(() => {
  w = freshWorld()
  resetDeliveryCache()
  const db = getDb()
  for (const t of ['dev_ops_deploys', 'chat_deploys', 'oss_sync_watch_state', 'changelog_entries', 'delivery_loop_merges', 'pr_terminal_states']) db.prepare(`DELETE FROM ${t}`).run()
})
afterAll(() => {
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('which cards have a pipeline', () => {
  it('a card with no pull request has none', async () => {
    expect(await run(card({ pr: null }))).toBeNull()
    expect(w.calls).toEqual([])
  })

  it("a pull request on another repo (not this install's own code) has none", async () => {
    expect(await run(card({ repo: 'acme/client-site' }))).toBeNull()
  })

  it('a pull request closed without merging has none', async () => {
    expect(await run(card({ state: 'closed' }))).toBeNull()
    w.pr = { state: 'CLOSED', mergedAt: null, mergeCommit: null, statusCheckRollup: [] }
    expect(await run(card({ state: 'open' }))).toBeNull()
  })

  it('an install that names no own code repo has none', async () => {
    w.ownRepos = []
    expect(await run(card())).toBeNull()
  })

  it('an install with no public copy has two steps, with no sync step', async () => {
    w.publicRepo = ''
    expect(states(await run(card()))).toEqual(['merged:done', 'live:not_yet(waiting_for_deploy)'])
  })
})

describe('PR merged', () => {
  it('open: not yet, and the later steps wait for the merge', async () => {
    w.pr = { state: 'OPEN', mergedAt: null, mergeCommit: null, statusCheckRollup: [] }
    expect(states(await run(card({ state: 'open' })))).toEqual([
      'merged:not_yet(pr_open)', 'synced:not_yet(waiting_for_merge)', 'live:not_yet(waiting_for_merge)',
    ])
  })

  it('merged: done with the merge time', async () => {
    const p = await run(card())
    expect(by(p, 'merged')).toEqual({ key: 'merged', state: 'done', at: '2026-12-10T08:00:00.000Z', reason: null })
  })

  it('GitHub says merged while the stored row still says open: done', async () => {
    expect(by(await run(card({ state: 'open' })), 'merged').state).toBe('done')
  })

  it('GitHub unreadable, stored row merged: done, with the commit and time from the stored records', async () => {
    w.pr = new Error('gh: HTTP 502')
    const c = card()
    getDb().prepare("INSERT INTO changelog_entries (repo, platform, pr_number, pr_url, merge_commit_sha, merged_at, title_eng) VALUES (?, 'app', 7, 'x', ?, ?, 't')").run(PRIVATE, M, MERGED_AT)
    w.live = NEWER.slice(0, 12)
    expect(states(await run(c))).toEqual(['merged:done', 'synced:not_yet(not_in_public_repo)', 'live:done'])
  })

  it('GitHub unreadable, stored row merged, no stored commit: the squash subject on main names it', async () => {
    w.pr = new Error('gh: HTTP 502')
    w.live = NEWER.slice(0, 12)
    expect(by(await run(card()), 'live').state).toBe('done')
  })

  it('GitHub unreadable and the stored row open: not yet', async () => {
    w.pr = new Error('gh: HTTP 502')
    expect(by(await run(card({ state: 'open' })), 'merged')).toMatchObject({ state: 'not_yet', reason: 'pr_open' })
  })

  it('GitHub unreadable and nothing stored: Not known for every step, never done', async () => {
    w.pr = new Error('gh: HTTP 502')
    const c = card({ pr: null })
    getDb().prepare('UPDATE objectives SET pr_number = 7, pr_url = ? WHERE id = ?').run(`https://github.com/${PRIVATE}/pull/7`, c.id)
    const p = await run(getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(c.id) as Objective)
    expect(states(p)).toEqual(['merged:unknown(pr_state_unreadable)', 'synced:unknown(pr_state_unreadable)', 'live:unknown(pr_state_unreadable)'])
  })

  it('merged but the merge commit cannot be found: the later steps are Not known', async () => {
    w.pr = { state: 'MERGED', mergedAt: MERGED_AT, mergeCommit: null, statusCheckRollup: [] }
    const p = await run(card(), { git: null })
    expect(states(p)).toEqual(['merged:done', 'synced:unknown(merge_commit_unknown)', 'live:unknown(merge_commit_unknown)'])
  })
})

describe('Public repo synced', () => {
  it('merged, public main built from an older commit: not yet', async () => {
    expect(by(await run(card()), 'synced')).toMatchObject({ state: 'not_yet', reason: 'not_in_public_repo', at: null })
  })

  it('the sync check on the merged pull request is still running: in progress', async () => {
    w.pr = { state: 'MERGED', mergedAt: MERGED_AT, mergeCommit: { oid: M }, statusCheckRollup: [{ name: SYNC_CHECK_NAME, status: 'IN_PROGRESS', conclusion: '' }] }
    expect(by(await run(card()), 'synced')).toMatchObject({ state: 'in_progress', reason: 'sync_check_running' })
  })

  it('the sync check failed: not yet, and it says the check failed', async () => {
    w.pr = { state: 'MERGED', mergedAt: MERGED_AT, mergeCommit: { oid: M }, statusCheckRollup: [{ name: SYNC_CHECK_NAME, status: 'COMPLETED', conclusion: 'FAILURE' }] }
    expect(by(await run(card()), 'synced')).toMatchObject({ state: 'not_yet', reason: 'sync_check_failed' })
  })

  it('in the open sync pull request: in progress', async () => {
    w.syncPr = [44, PUB_PR_HEAD, NEWER]
    expect(by(await run(card()), 'synced')).toMatchObject({ state: 'in_progress', reason: 'in_sync_pr' })
  })

  it('in the open sync pull request that the sync watcher found blocked: in progress, blocked', async () => {
    w.syncPr = [44, PUB_PR_HEAD, M]
    getDb().prepare("INSERT INTO oss_sync_watch_state (repo, pr_number, head_sha, last_outcome) VALUES (?, 44, ?, 'blocked')").run(PUBLIC, PUB_PR_HEAD)
    expect(by(await run(card()), 'synced')).toMatchObject({ state: 'in_progress', reason: 'in_sync_pr_blocked' })
  })

  it('an open sync pull request built from an older commit does not count', async () => {
    w.syncPr = [44, PUB_PR_HEAD, OLD]
    expect(by(await run(card()), 'synced')).toMatchObject({ state: 'not_yet', reason: 'not_in_public_repo' })
  })

  it('public main carries the merge: done, dated by the first sync that carried it', async () => {
    w.publicMain = [
      [PUB_NEW, '2026-12-10T09:30:00Z', NEWER],
      [sha('d'), '2026-12-10T09:00:00Z', M],
      [PUB_OLD, '2026-12-09T00:00:00Z', OLD],
    ]
    expect(by(await run(card()), 'synced')).toEqual({ key: 'synced', state: 'done', at: '2026-12-10T09:00:00.000Z', reason: null })
  })

  it('synced but not live', async () => {
    w.publicMain = [[PUB_NEW, '2026-12-10T09:30:00Z', NEWER]]
    expect(states(await run(card()))).toEqual(['merged:done', 'synced:done', 'live:not_yet(waiting_for_deploy)'])
  })

  it('the public repo cannot be read: Not known', async () => {
    w.publicMain = null
    w.syncPr = undefined
    expect(by(await run(card()), 'synced')).toMatchObject({ state: 'unknown', reason: 'public_repo_unreadable', at: null })
  })

  it('no credential for the public repo: Not known', async () => {
    w.hasPublicCred = false
    expect(by(await run(card()), 'synced')).toMatchObject({ state: 'unknown', reason: 'public_repo_unreadable' })
  })

  it('the public repo is readable but the code history is not: Not known', async () => {
    w.publicMain = [[PUB_NEW, '2026-12-10T09:30:00Z', NEWER]]
    const p = await run(card(), { git: null })
    expect(by(p, 'synced')).toMatchObject({ state: 'unknown', reason: 'history_unreadable' })
  })
})

describe('Live on server', () => {
  it('the live commit is older than the merge: not yet', async () => {
    expect(by(await run(card()), 'live')).toMatchObject({ state: 'not_yet', reason: 'waiting_for_deploy', at: null })
  })

  it('a deploy is running: in progress', async () => {
    getDb().prepare("INSERT INTO dev_ops_deploys (bot_slug, status, created_at) VALUES ('delivery-loop', 'started', ?)").run('2026-12-10 09:50:00')
    expect(by(await run(card()), 'live')).toMatchObject({ state: 'in_progress', reason: 'deploy_running' })
  })

  it('a deploy row left on "started" long ago is not a running deploy', async () => {
    const old = new Date(T0 - DEPLOY_RUNNING_MAX_MS - 60_000).toISOString().replace('T', ' ').slice(0, 19)
    getDb().prepare("INSERT INTO dev_ops_deploys (bot_slug, status, created_at) VALUES ('delivery-loop', 'started', ?)").run(old)
    expect(by(await run(card()), 'live')).toMatchObject({ state: 'not_yet', reason: 'waiting_for_deploy' })
  })

  it('the live commit is the merge commit: done', async () => {
    w.live = M.slice(0, 12)
    expect(by(await run(card()), 'live')).toMatchObject({ state: 'done', reason: null })
  })

  it('the live commit contains the merge commit: done, dated by the deploy that brought it', async () => {
    w.live = NEWEST.slice(0, 12)
    const db = getDb()
    db.prepare("INSERT INTO dev_ops_deploys (bot_slug, status, to_sha, created_at, finished_at) VALUES ('delivery-loop', 'deployed', ?, '2026-12-10 07:00:00', '2026-12-10 07:05:00')").run(OLD)
    db.prepare("INSERT INTO dev_ops_deploys (bot_slug, status, to_sha, created_at, finished_at) VALUES ('delivery-loop', 'deployed', ?, '2026-12-10 08:30:00', '2026-12-10 08:40:00')").run(NEWER)
    db.prepare("INSERT INTO dev_ops_deploys (bot_slug, status, to_sha, created_at, finished_at) VALUES ('delivery-loop', 'deployed', ?, '2026-12-10 09:30:00', '2026-12-10 09:40:00')").run(NEWEST)
    expect(by(await run(card()), 'live')).toEqual({ key: 'live', state: 'done', at: '2026-12-10T08:40:00.000Z', reason: null })
  })

  it('a finished deploy record never makes it live: only the running commit does', async () => {
    getDb().prepare("INSERT INTO dev_ops_deploys (bot_slug, status, to_sha, created_at, finished_at) VALUES ('delivery-loop', 'deployed', ?, '2026-12-10 08:30:00', '2026-12-10 08:40:00')").run(NEWEST)
    getDb().prepare("INSERT INTO chat_deploys (user_id, agent_slug, to_commit, outcome, finished_at) VALUES (1, 'operation-kit-dev', ?, 'deployed', '2026-12-10 08:45:00')").run(NEWEST)
    expect(by(await run(card()), 'live')).toMatchObject({ state: 'not_yet', at: null })
  })

  it('no checkout: GitHub compare answers (contains = done, behind = not yet)', async () => {
    w.local = null
    w.compare = PRIVATE_ORDER
    w.live = NEWER.slice(0, 12)
    expect(by(await run(card()), 'live').state).toBe('done')
    resetDeliveryCache()
    w.live = OLD.slice(0, 12)
    expect(by(await run(card()), 'live')).toMatchObject({ state: 'not_yet', reason: 'waiting_for_deploy' })
  })

  it('the checkout does not have the commits yet: it does not guess, GitHub compare answers', async () => {
    w.local = [OLD]
    w.compare = PRIVATE_ORDER
    w.live = NEWER.slice(0, 12)
    expect(by(await run(card()), 'live').state).toBe('done')
  })

  it('a shallow checkout saying "not an ancestor" is not an answer', async () => {
    w.shallow = true
    expect(by(await run(card()), 'live')).toMatchObject({ state: 'unknown', reason: 'history_unreadable' })
  })

  it('the server runs a public commit: its sync trailer decides', async () => {
    w.local = PRIVATE_ORDER
    w.live = PUB_NEW.slice(0, 12)
    w.publicAt = { [PUB_NEW]: [[PUB_NEW, '2026-12-10T09:30:00Z', NEWER], [PUB_OLD, '2026-12-09T00:00:00Z', OLD]] }
    expect(by(await run(card()), 'live').state).toBe('done')
    resetDeliveryCache()
    w.live = PUB_OLD.slice(0, 12)
    w.publicAt = { [PUB_OLD]: [[PUB_OLD, '2026-12-09T00:00:00Z', OLD]] }
    expect(by(await run(card()), 'live')).toMatchObject({ state: 'not_yet', reason: 'waiting_for_deploy' })
  })

  it('the live commit is not known: Not known', async () => {
    w.live = null
    expect(by(await run(card()), 'live')).toMatchObject({ state: 'unknown', reason: 'live_commit_unreadable', at: null })
  })

  it('no checkout and GitHub cannot be read: Not known, never Live', async () => {
    w.local = null
    w.compare = null
    w.live = NEWEST.slice(0, 12)
    w.publicMain = null
    w.syncPr = undefined
    expect(states(await run(card()))).toEqual(['merged:done', 'synced:unknown(public_repo_unreadable)', 'live:unknown(history_unreadable)'])
  })

  it('a live commit found in neither repo: Not known', async () => {
    w.live = sha('9').slice(0, 12)
    w.compare = PRIVATE_ORDER
    expect(by(await run(card()), 'live')).toMatchObject({ state: 'unknown', reason: 'history_unreadable' })
  })

  it('merged, synced and live', async () => {
    w.live = NEWER.slice(0, 12)
    w.publicMain = [[PUB_NEW, '2026-12-10T09:30:00Z', NEWER]]
    expect(states(await run(card()))).toEqual(['merged:done', 'synced:done', 'live:done'])
  })
})

describe('what a reader gets', () => {
  it('only step states, times and reason codes from the closed list: no commit id, path or repo detail', async () => {
    w.syncPr = [44, PUB_PR_HEAD, M]
    getDb().prepare("INSERT INTO dev_ops_deploys (bot_slug, status, to_sha, backup_dir, detail, created_at, finished_at) VALUES ('delivery-loop', 'deployed', ?, '/opt/operationkit/backups/pre-update-1', 'ok', '2026-12-10 08:30:00', '2026-12-10 08:40:00')").run(NEWER)
    w.live = NEWER.slice(0, 12)
    const p = (await run(card()))!
    expect(Object.keys(p).sort()).toEqual(['checked_at', 'pr_number', 'pr_url', 'steps'])
    for (const s of p.steps) {
      expect(Object.keys(s).sort()).toEqual(['at', 'key', 'reason', 'state'])
      if (s.reason) expect(DELIVERY_REASONS).toContain(s.reason)
      if (s.state !== 'done') expect(s.at).toBeNull()
    }
    const text = JSON.stringify(p)
    for (const secret of [M, NEWER, OLD, PUB_PR_HEAD, M.slice(0, 12), NEWER.slice(0, 12), '/opt/', 'backups', PUBLIC]) expect(text).not.toContain(secret)
  })

  it('GitHub answers are kept for a short time; a forced refresh asks again', async () => {
    const c = card()
    await run(c)
    const first = w.calls.length
    expect(first).toBeGreaterThan(0)
    await run(c)
    expect(w.calls.length).toBe(first)
    await run(c, { now: () => T0 + 20_000, refresh: true })
    expect(w.calls.length).toBeGreaterThan(first)
  })

  it('a read that failed is asked again soon and never served as an older answer', async () => {
    const c = card()
    w.live = NEWER.slice(0, 12)
    expect(by(await run(c), 'merged').state).toBe('done')
    resetDeliveryCache()
    w.pr = new Error('gh: HTTP 502')
    getDb().prepare("UPDATE objective_prs SET state = 'unknown' WHERE objective_id = ?").run(c.id)
    const c2 = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(c.id) as Objective
    expect(by(await run(c2), 'live').state).toBe('unknown')
    w.pr = freshWorld().pr
    expect(by(await run(c2, { now: () => T0 + 16_000 }), 'live').state).toBe('done')
  })
})

describe('helpers', () => {
  it('syncCheckOf reads the sync check among the checks', () => {
    expect(syncCheckOf([])).toBe('absent')
    expect(syncCheckOf([{ name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }])).toBe('absent')
    expect(syncCheckOf([{ name: SYNC_CHECK_NAME, status: 'QUEUED' }])).toBe('running')
    expect(syncCheckOf([{ name: SYNC_CHECK_NAME, status: 'COMPLETED', conclusion: 'SKIPPED' }])).toBe('passed')
    expect(syncCheckOf([{ name: SYNC_CHECK_NAME, status: 'COMPLETED', conclusion: 'CANCELLED' }])).toBe('failed')
    expect(syncCheckOf(null)).toBe('absent')
  })

  it('toIso reads a database time as UTC', () => {
    expect(toIso('2026-12-10 08:40:00')).toBe('2026-12-10T08:40:00.000Z')
    expect(toIso('2026-12-10T08:40:00+01:00')).toBe('2026-12-10T07:40:00.000Z')
    expect(toIso('')).toBeNull()
    expect(toIso('soon')).toBeNull()
  })

  it('liveContainsCommit never answers when it cannot tell', () => {
    const git = (code: (args: string[]) => number, shallow = 'false') => (args: string[]) =>
      args[1] === '--is-shallow-repository' ? { code: 0, out: shallow } : { code: code(args), out: '' }
    expect(liveContainsCommit(git(() => 0), NEWER, M)).toBe(true)
    expect(liveContainsCommit(git(a => (a[0] === 'merge-base' ? 1 : 0)), OLD, M)).toBe(false)
    expect(liveContainsCommit(git(a => (a[0] === 'merge-base' ? 1 : 0), 'true'), OLD, M)).toBeNull()
    expect(liveContainsCommit(git(a => (a[0] === 'rev-parse' ? 1 : 0)), OLD, M)).toBeNull()
    expect(liveContainsCommit(git(() => -1), OLD, M)).toBeNull()
    expect(liveContainsCommit(git(() => 0), 'not-a-commit', M)).toBeNull()
  })
})
