/** obj 905141 — two connector gaps on one card never withdraw and recreate each other's access decision. */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-card-access-905141-'))
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'test-secret-card-access-902836-xxxx'
process.env.TRANSCRIPT_DIR = TMP
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64')
process.env.CC_REDACT_ENV_FILES = ''

const { initDb, getDb } = await import('../db/index.js')
const githubTokens = await import('./user-github-tokens.js')
const pf = await import('./card-access-preflight.js')

const OWNER = 21
const PAT = 'github_pat_11ACCESS_ownerSecret_000000000000'
const WS = 'ws-a'
const REPO = 'Acme/App'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

function addCard(over: Record<string, unknown> = {}): number {
  const row = { title: 'card', status: 'queue', workspace: WS, project: 'app', create_pr: 1, created_by: OWNER, agent_context: 'general', ...over }
  const cols = Object.keys(row)
  return Number(getDb().prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...cols.map(c => (row as Record<string, unknown>)[c])).lastInsertRowid)
}
const card = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Loose
const openDecisions = () => getDb().prepare("SELECT * FROM decisions WHERE state = 'open' ORDER BY id").all() as Loose[]

/** startCard as production does it: the start route runs startSession, whose first step is this guard. */
function starter(started: number[]) {
  return async (id: number) => {
    try {
      await pf.enforceCardAccess(card(id), {}, getDb())
    } catch {
      return false
    }
    getDb().prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(id)
    started.push(id)
    return true
  }
}

async function blocked(id: number, deps: Parameters<typeof pf.enforceCardAccess>[1] = {}): Promise<Loose> {
  try {
    await pf.enforceCardAccess(card(id), deps, getDb())
  } catch (err) {
    return err
  }
  return null
}

beforeAll(() => {
  initDb()
})
afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  db.exec(`DELETE FROM objectives; DELETE FROM user_github_tokens; DELETE FROM users; DELETE FROM workspace_repos; DELETE FROM decisions; DELETE FROM secrets;
           DELETE FROM settings WHERE key IN ('connector_access_default_deny', '${pf.PREFLIGHT_SETTING}');`)
  try { db.exec('DELETE FROM connector_access') } catch { /* lazy table */ }
  pf.ensureAccessGapSchema(db)
  db.exec('DELETE FROM card_access_gaps; DELETE FROM card_access_waits;')
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'owner', 'x', 'admin')`).run(OWNER)
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(WS, WS)
  db.prepare(`INSERT INTO workspace_repos (workspace, name, github) VALUES (?, 'app', ?)`).run(WS, REPO)
  githubTokens.upsert(OWNER, { rawToken: PAT, login: 'owner-gh', githubUserId: 1, email: '1+owner-gh@users.noreply.github.com', scopes: null, tokenType: 'pat_fine' })
})

const allDecisions = () => getDb().prepare('SELECT * FROM decisions ORDER BY id').all() as Loose[]
const activityCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM activity_log').get() as { n: number }).n
/** One pre-start pass as production runs it each minute: the start guard, then the tick. */
async function pass(id: number, started: number[] = []) {
  const err = await blocked(id)
  const sync = await pf.syncAccessGaps(getDb(), { startCard: starter(started) })
  return { err, sync }
}
/** The card of #905132: opens a PR (GitHub push) and reads Google Drive; neither is available. */
function twoGapCard(): number {
  getDb().exec('DELETE FROM user_github_tokens')
  return addCard({ title: 'v29 site', description: 'Read the bundle in the Google Drive folder and open a PR' })
}

beforeEach(() => {
  pf.resetAccessDecisionCapLog()
  try { getDb().exec('DELETE FROM activity_log') } catch { /* lazy table */ }
})

describe('obj 905141 — one card, two connector gaps (GitHub push + Google Drive read)', () => {
  it('c1: 10 pre-start passes keep the same open decisions: none superseded, none created after pass 1', async () => {
    const id = twoGapCard()
    const first = await pass(id)
    expect(first.err).toBeInstanceOf(pf.CardAccessBlockedError)
    expect(first.err.gaps.map((g: Loose) => g.item).sort()).toEqual(['github', 'google'])
    const afterFirst = openDecisions().map(d => d.id)
    expect(afterFirst).toHaveLength(2)
    expect(openDecisions().map(d => d.question).sort()).toEqual([
      `How should cards in ${WS} get GitHub push access?`,
      `How should cards in ${WS} get Google Drive read access?`,
    ])
    for (let i = 2; i <= 10; i++) {
      const p = await pass(id)
      expect(p.sync.reraised).toEqual([])
      expect(openDecisions().map(d => d.id)).toEqual(afterFirst)
    }
    const all = allDecisions()
    expect(all.map(d => d.id)).toEqual(afterFirst) // nothing created after pass 1
    expect(all.filter(d => d.state === 'withdrawn')).toEqual([])
    expect(all.filter(d => /superseded/.test(String(d.withdrawn_reason ?? '')))).toEqual([])
  })

  it('c2: a repeat pass with an unchanged gap writes no decision row, no withdrawal and no notification', async () => {
    const id = twoGapCard()
    await pass(id)
    const snap = () => JSON.stringify(allDecisions().map(d => [d.id, d.state, d.withdrawn_reason, d.updated_at]))
    const before = { decisions: snap(), activity: activityCount(), gaps: JSON.stringify(getDb().prepare('SELECT id, state, decision_id FROM card_access_gaps ORDER BY id').all()) }
    expect(before.activity).toBe(2) // one "Waiting for access" note per gap, from pass 1 only
    await pass(id)
    await pass(id)
    expect(snap()).toBe(before.decisions)
    expect(activityCount()).toBe(before.activity)
    expect(JSON.stringify(getDb().prepare('SELECT id, state, decision_id FROM card_access_gaps ORDER BY id').all())).toBe(before.gaps)
  })

  it('c3: the per-card cap — past the hourly limit no decision is created and ONE line is logged', async () => {
    const id = twoGapCard()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await pass(id)
      // Something outside the check keeps withdrawing the decisions (the old loop, or a person): the check re-raises up to the cap only.
      for (let i = 0; i < 8; i++) {
        getDb().prepare("UPDATE decisions SET state = 'withdrawn', withdrawn_reason = 'test' WHERE state = 'open'").run()
        await pass(id)
      }
      expect(allDecisions()).toHaveLength(pf.MAX_ACCESS_DECISIONS_PER_CARD_PER_HOUR)
      expect(pf.accessDecisionsLastHour(getDb(), id)).toBe(pf.MAX_ACCESS_DECISIONS_PER_CARD_PER_HOUR)
      const capLines = warn.mock.calls.map(c => String(c[0])).filter(l => l.includes('cap reached'))
      expect(capLines).toHaveLength(1)
      expect(capLines[0]).toContain(`card #${id}`)
      // Decisions older than the rolling hour no longer count: the check may ask again.
      getDb().prepare("UPDATE decisions SET created_at = datetime('now', '-2 hours')").run()
      await pass(id)
      expect(allDecisions().length).toBeGreaterThan(pf.MAX_ACCESS_DECISIONS_PER_CARD_PER_HOUR)
    } finally {
      warn.mockRestore()
    }
  })

  it('c4: a decision is withdrawn only when ITS gap is gone (fixed, then card cancelled); waiting cards restart by themselves', async () => {
    const id = twoGapCard()
    const other = addCard({ title: 'only needs GitHub' })
    await pass(id)
    await blocked(other)
    const open = openDecisions()
    expect(open).toHaveLength(2)
    const gh = open.find(d => /GitHub/.test(d.question))
    const drive = open.find(d => /Drive/.test(d.question))

    // GitHub is fixed: only the GitHub decision is withdrawn; the GitHub-only card restarts by itself.
    githubTokens.upsert(OWNER, { rawToken: PAT, login: 'owner-gh', githubUserId: 1, email: '1+owner-gh@users.noreply.github.com', scopes: null, tokenType: 'pat_fine' })
    const started: number[] = []
    const r = await pf.syncAccessGaps(getDb(), { startCard: starter(started) })
    expect(r.resolved).toHaveLength(1)
    expect(started).toEqual([other])
    expect(card(other).status).toBe('working')
    const ghNow = allDecisions().find(d => d.id === gh.id)
    expect(ghNow.state).toBe('withdrawn')
    expect(ghNow.withdrawn_reason).toMatch(/works now/)
    expect(openDecisions().map(d => d.id)).toEqual([drive.id]) // the Drive gap is still there, so is its decision
    for (let i = 0; i < 3; i++) await pass(id)
    expect(openDecisions().map(d => d.id)).toEqual([drive.id])

    // The card is cancelled: nothing waits on the Drive gap any more, so its decision goes too.
    getDb().prepare("UPDATE objectives SET status = 'cancelled' WHERE id = ?").run(id)
    await pf.syncAccessGaps(getDb(), { startCard: starter(started) })
    const driveNow = allDecisions().find(d => d.id === drive.id)
    expect(driveNow.state).toBe('withdrawn')
    expect(driveNow.withdrawn_reason).toMatch(/no card waits/)
    expect(allDecisions()).toHaveLength(2)
  })
})
