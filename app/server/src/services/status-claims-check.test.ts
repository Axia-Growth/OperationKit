import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { checkStatusClaims, readPrFacts } from './status-claims-check.js'

function board() {
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE objectives (id INTEGER PRIMARY KEY, workspace TEXT, pr_url TEXT, ai_review_verdict TEXT)`)
  const add = db.prepare('INSERT INTO objectives (id, workspace, pr_url, ai_review_verdict) VALUES (?, ?, ?, ?)')
  add.run(901805, 'operationkit', 'https://github.com/your-org/operationkit/pull/900', 'fail')
  add.run(901806, 'operationkit', 'https://github.com/your-org/operationkit/pull/901', 'pass')
  add.run(901807, 'operationkit', null, null) // a wake card: no PR of its own
  return db
}

type Pr = { state: string; mergeStateStatus: string; statusCheckRollup: unknown[] }
function gh(prs: Record<string, Pr>, calls: string[] = []) {
  return async (_file: string, args: string[]) => {
    const key = `${args[args.indexOf('--repo') + 1]}#${args[2]}`
    calls.push(key)
    const pr = prs[key]
    if (!pr) throw new Error('HTTP 404: Not Found')
    return JSON.stringify(pr)
  }
}
const ok = { name: 'gate', status: 'COMPLETED', conclusion: 'SUCCESS' }
const running = { name: 'gate', status: 'IN_PROGRESS', conclusion: '' }
const repo = 'your-org/operationkit'
const now = new Date('2026-12-02T10:00:00Z')

describe('checkStatusClaims', () => {
  it('reads the named card\'s PR now and marks a green claim the AI review and BLOCKED contradict', async () => {
    const calls: string[] = []
    const exec = gh({ [`${repo}#900`]: { state: 'OPEN', mergeStateStatus: 'BLOCKED', statusCheckRollup: [ok] } }, calls)
    const r = await checkStatusClaims(board(), 'Closed out: #901805 is green and mergeable.', { objectiveId: 901807, exec, now })
    expect(calls).toEqual([`${repo}#900`])
    expect(r.text).toContain('green [not confirmed now: #901805 (PR #900): CI: green · BLOCKED · ai: fail]')
    expect(r.text).toContain('Checked now (2026-12-02 10:00 UTC, this turn):\n- #901805 (PR #900): CI: green · BLOCKED · ai: fail')
  })

  it('resolves a bare "PR #901" to the one repo on the board with that number', async () => {
    const exec = gh({ [`${repo}#901`]: { state: 'OPEN', mergeStateStatus: 'BLOCKED', statusCheckRollup: [running] } })
    const r = await checkStatusClaims(board(), 'PR #901 green, MERGEABLE.', { objectiveId: 901807, exec, now })
    expect(r.unbacked.map(u => u.claim)).toEqual(['green', 'MERGEABLE'])
    expect(r.text).toContain('- PR #901: CI: pending (gate) · BLOCKED · ai: pass')
  })

  it('uses the card\'s own PR for a claim that names nothing', async () => {
    const exec = gh({ [`${repo}#901`]: { state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: [ok] } })
    const r = await checkStatusClaims(board(), 'CI is green and the PR is mergeable.', { objectiveId: 901806, exec, now })
    expect(r.changed).toBe(false)
  })

  it('a GitHub read error backs nothing', async () => {
    const r = await checkStatusClaims(board(), 'All green.', { objectiveId: 901806, exec: gh({}), now })
    expect(r.text).toContain('[not confirmed now: PR #901: not checked (GitHub could not be read: HTTP 404: Not Found) · ai: pass]')
  })

  it('makes no GitHub call for text that names no PR and claims nothing', async () => {
    const calls: string[] = []
    const r = await checkStatusClaims(board(), 'Read three cards; nothing to close.', { objectiveId: 901807, exec: gh({}, calls), now })
    expect(calls).toEqual([])
    expect(r.changed).toBe(false)
  })

  it('a green claim on a wake card with no PR named is marked as not checked', async () => {
    const calls: string[] = []
    const r = await checkStatusClaims(board(), 'Everything is green.', { objectiveId: 901807, exec: gh({}, calls), now })
    expect(calls).toEqual([])
    expect(r.text).toBe('Everything is green [not confirmed now: no check made now].')
  })

  it('reads each PR once even when named twice', async () => {
    const calls: string[] = []
    const exec = gh({ [`${repo}#900`]: { state: 'OPEN', mergeStateStatus: 'CLEAN', statusCheckRollup: [ok] } }, calls)
    await checkStatusClaims(board(), `#901805 and https://github.com/${repo}/pull/900 are green.`, { exec, now })
    expect(calls).toEqual([`${repo}#900`])
  })
})

describe('readPrFacts', () => {
  it('never throws', async () => {
    const f = await readPrFacts(async () => 'not json', repo, 1)
    expect(f.state).toBeNull()
    expect(f.error).toBeTruthy()
  })
})
