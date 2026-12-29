/**
 * obj 902836 — a card's access is checked BEFORE it starts, and every gap gets
 * ONE Needs-you decision per workspace, never one per card.
 *
 *  - Three cards that need the same missing GitHub grant: exactly one open
 *    decision; all three restart once the grant is fixed; the decision is withdrawn.
 *  - Repro of #902821 (after PR 1177): a pack-scoped bot's card under the owner's
 *    "All agents" GitHub rule starts with no gap and gets a working GitHub login
 *    in its spawn env (broker on, the owner's git identity).
 *  - A secret the card names: missing = one decision with the masked form; saved
 *    later = the waiting cards restart. No secret value in any decision, log line
 *    or error text.
 *  - Option B ("start without it") waives the gap: waiting cards and later cards start.
 *  - A tooling gap (repo folder missing) goes to the owner bot as ONE wake, no decision.
 *  - The kill switch starts every card as before; a non-access folder error is left to the spawn.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-card-access-902836-'))
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'test-secret-card-access-902836-xxxx'
process.env.TRANSCRIPT_DIR = TMP
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64')
process.env.CC_REDACT_ENV_FILES = ''

const { initDb, getDb } = await import('../db/index.js')
const githubTokens = await import('./user-github-tokens.js')
const { setAccess } = await import('../connectors/access.js')
const { setSecret } = await import('./secrets-store.js')
const { buildSpawnEnv } = await import('./session-spawn-env.js')
const pf = await import('./card-access-preflight.js')

const OWNER = 21
const PAT = 'github_pat_11ACCESS_ownerSecret_000000000000'
const SECRET_VALUE = 'ghl_value_never_echoed_902836x'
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

describe('three cards, one missing GitHub grant', () => {
  it('exactly one open decision; all three restart once the grant is fixed', async () => {
    // The owner's "Who can use it" rule leaves out the agent the cards run as.
    setAccess('github', OWNER, { agents: ['someone-else'], workspaces: null, allow_delegated: false })
    const ids = [addCard({ title: 'seo a' }), addCard({ title: 'seo b' }), addCard({ title: 'seo c' })]
    const errs = await Promise.all(ids.map(id => blocked(id)))
    for (const e of errs) {
      expect(e).toBeInstanceOf(pf.CardAccessBlockedError)
      expect(e.gaps).toEqual([expect.objectContaining({ item: 'github', reason: 'access_rule' })])
    }
    const open = openDecisions()
    expect(open).toHaveLength(1)
    expect(open[0].objective_id).toBe(ids[0])
    expect(errs.map(e => e.gaps[0].decision_id)).toEqual([open[0].id, open[0].id, open[0].id])
    expect(open[0].question).toMatch(/GitHub/)
    // A second start attempt of a waiting card raises nothing new.
    await blocked(ids[1])
    expect(openDecisions()).toHaveLength(1)
    // Cards stay queued.
    expect(ids.map(id => card(id).status)).toEqual(['queue', 'queue', 'queue'])

    // Nothing fixed yet: the tick restarts nothing.
    const started: number[] = []
    let r = await pf.syncAccessGaps(getDb(), { startCard: starter(started) })
    expect(r.restarted).toEqual([])
    expect(openDecisions()).toHaveLength(1)

    // The owner fixes the rule (All agents).
    setAccess('github', OWNER, { agents: null, workspaces: null, allow_delegated: false })
    r = await pf.syncAccessGaps(getDb(), { startCard: starter(started) })
    expect(r.resolved).toHaveLength(1)
    expect(started.sort()).toEqual([...ids].sort())
    expect(ids.map(id => card(id).status)).toEqual(['working', 'working', 'working'])
    expect(openDecisions()).toHaveLength(0)
    const d = getDb().prepare('SELECT state, withdrawn_reason FROM decisions WHERE id = ?').get(errs[0].gaps[0].decision_id) as Loose
    expect(d.state).toBe('withdrawn')
    expect(d.withdrawn_reason).toMatch(/GitHub works now/)
  })

  it('no GitHub connection at all: one decision for the owner, cards restart once connected', async () => {
    getDb().exec('DELETE FROM user_github_tokens')
    const ids = [addCard(), addCard(), addCard()]
    for (const id of ids) expect((await blocked(id)).gaps[0]).toMatchObject({ item: 'github', reason: 'not_connected' })
    expect(openDecisions()).toHaveLength(1)
    githubTokens.upsert(OWNER, { rawToken: PAT, login: 'owner-gh', githubUserId: 1, email: '1+owner-gh@users.noreply.github.com', scopes: null, tokenType: 'pat_fine' })
    const started: number[] = []
    await pf.syncAccessGaps(getDb(), { startCard: starter(started) })
    expect(started).toHaveLength(3)
  })

  it('a card in ANOTHER workspace with the same gap gets its own decision (one per gap per workspace)', async () => {
    getDb().prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('ws-b', 'ws-b')`).run()
    getDb().prepare(`INSERT INTO workspace_repos (workspace, name, github) VALUES ('ws-b', 'app', ?)`).run(REPO)
    getDb().exec('DELETE FROM user_github_tokens')
    await blocked(addCard())
    await blocked(addCard({ workspace: 'ws-b' }))
    expect(openDecisions().map(d => d.workspace).sort()).toEqual(['ws-a', 'ws-b'])
  })

  it('a card that does not open a PR, or whose project has no GitHub link, is not held for GitHub', async () => {
    getDb().exec('DELETE FROM user_github_tokens')
    expect(await blocked(addCard({ create_pr: 0 }))).toBeNull()
    expect(await blocked(addCard({ project: 'local-only' }))).toBeNull()
    expect(openDecisions()).toHaveLength(0)
  })
})

describe('repro #902821 — a card started after PR 1177 under "All agents"', () => {
  it('a pack-scoped bot (example-cto) card starts with no gap and its spawn env has a working GitHub login', async () => {
    const id = addCard({ agent_context: 'example-cto', title: 'Example CTO card' })
    // No connector_access row = the owner's rule is All agents.
    const report = await pf.checkCardAccess(getDb(), card(id))
    expect(report.gaps).toEqual([])
    expect(report.supplied).toContain('github:connection')
    expect(await blocked(id)).toBeNull()
    const env = buildSpawnEnv({ objective: card(id), homeDir: TMP, sessionKind: 'worker' })
    expect(env.CC_GITHUB_BROKER).toBe('1')
    expect(env.GIT_IDENTITY).toBe('user')
    expect(env.GIT_AUTHOR_NAME).toBe('owner-gh')
    expect(JSON.stringify(env)).not.toContain(PAT)
  })

  it('with the old "must be named" rule switched back on, the same card is held and gets ONE decision', async () => {
    getDb().prepare(`INSERT INTO settings (key, value) VALUES ('connector_access_default_deny', '1')`).run()
    const a = addCard({ agent_context: 'example-cto' })
    const b = addCard({ agent_context: 'example-cto' })
    expect((await blocked(a)).gaps[0]).toMatchObject({ item: 'github', reason: 'no_grant' })
    await blocked(b)
    expect(openDecisions()).toHaveLength(1)
  })
})

describe('secrets the card names', () => {
  it('missing: one decision with the masked form; saved later: every waiting card restarts; no value anywhere', async () => {
    const NEEDED_NAME = 'GHL_PIT_902836'
    const desc = 'Pull contacts with curl -H "Authorization: Bearer $GHL_PIT_902836" and push to the CRM.'
    const ids = [addCard({ create_pr: 0, description: desc }), addCard({ create_pr: 0, description: desc })]
    for (const id of ids) expect((await blocked(id)).gaps[0]).toMatchObject({ item: 'secret', label: NEEDED_NAME, reason: 'not_saved' })
    const open = openDecisions()
    expect(open).toHaveLength(1)
    expect(JSON.parse(open[0].secret_request)).toMatchObject({ name: NEEDED_NAME, scope: 'workspace' })

    setSecret({ scope: { scopeType: 'workspace', workspace: WS }, key: NEEDED_NAME, value: SECRET_VALUE, actorUserId: OWNER })
    const started: number[] = []
    await pf.syncAccessGaps(getDb(), { startCard: starter(started) })
    expect(started.sort()).toEqual([...ids].sort())
    // A later card in the workspace is not held and nothing is asked again.
    expect(await blocked(addCard({ create_pr: 0, description: desc }))).toBeNull()
    expect(openDecisions()).toHaveLength(0)

    const everything = JSON.stringify([
      getDb().prepare('SELECT * FROM decisions').all(),
      getDb().prepare('SELECT * FROM card_access_gaps').all(),
      getDb().prepare('SELECT * FROM activity_log').all(),
    ])
    expect(everything).not.toContain(SECRET_VALUE)
  })

  it('a held secret is never a gap', async () => {
    setSecret({ scope: { scopeType: 'workspace', workspace: WS }, key: 'APIFY_API_TOKEN', value: SECRET_VALUE, actorUserId: OWNER })
    const id = addCard({ create_pr: 0, description: 'Run the actor with {{secret:APIFY_API_TOKEN}}' })
    const r = await pf.checkCardAccess(getDb(), card(id))
    expect(r.gaps).toEqual([])
    expect(r.supplied).toEqual(['secret:APIFY_API_TOKEN'])
  })

  it('names the platform hands every session, and plain env words, are not secrets the card needs', () => {
    expect(pf.cardSecretNames('use $CC_SESSION_TOKEN, $GH_TOKEN, $HOME and $DEBUG; then $HUNTER_API_KEY and ${TWENTY_BD_API_KEY} and {{secret:GROK_SESSION_COOKIE}}').sort())
      .toEqual(['GROK_SESSION_COOKIE', 'HUNTER_API_KEY', 'TWENTY_BD_API_KEY'])
  })
})

describe('Google read', () => {
  it('only an explicit Gmail / "Google <product>" counts; "drive traffic" or a spreadsheet does not', () => {
    expect(pf.cardGoogleNeeds('Read the Gmail thread and the Google Drive folder').map(n => n.area)).toEqual(['gmail', 'drive'])
    expect(pf.cardGoogleNeeds('Drive more traffic; update the sheet; check the inbox count')).toEqual([])
  })

  it('a card that needs Gmail with no Google connection: one decision for all such cards', async () => {
    const ids = [addCard({ create_pr: 0, description: 'Summarise the Gmail inbox for the week' }), addCard({ create_pr: 0, description: 'Find the invoice in Gmail' })]
    for (const id of ids) expect((await blocked(id)).gaps[0]).toMatchObject({ item: 'google', label: 'Gmail' })
    const open = openDecisions()
    expect(open).toHaveLength(1)
    expect(JSON.parse(open[0].options)[0].label).toMatch(/Gmail read access/)
  })
})

describe('option B waives the gap', () => {
  it('waiting cards start, and a later card with the same gap starts too', async () => {
    // obj 904732: a secret gap (a GitHub gap on a PR card is never waived; see card-github-guard.test.ts).
    const desc = 'Use $WAIVE_ME_API_KEY when it is there.'
    const a = addCard({ create_pr: 0, description: desc })
    const b = addCard({ create_pr: 0, description: desc })
    await blocked(a)
    await blocked(b)
    const [d] = openDecisions()
    getDb().prepare("UPDATE decisions SET state = 'decided', chosen = 'B' WHERE id = ?").run(d.id)
    const started: number[] = []
    const r = await pf.syncAccessGaps(getDb(), { startCard: starter(started) })
    expect(r.waived).toHaveLength(1)
    expect(started.sort()).toEqual([a, b].sort())
    expect(await blocked(addCard({ create_pr: 0, description: desc }))).toBeNull()
  })
})

describe('the decision goes away while cards still wait', () => {
  it('its card was cancelled: the next waiting card gets the one decision again', async () => {
    getDb().exec('DELETE FROM user_github_tokens')
    const a = addCard()
    const b = addCard()
    await blocked(a)
    await blocked(b)
    const [d] = openDecisions()
    getDb().prepare("UPDATE objectives SET status = 'cancelled' WHERE id = ?").run(a)
    getDb().prepare("UPDATE decisions SET state = 'withdrawn' WHERE id = ?").run(d.id)
    const r = await pf.syncAccessGaps(getDb(), {})
    expect(r.reraised).toHaveLength(1)
    const open = openDecisions()
    expect(open).toHaveLength(1)
    expect(open[0].objective_id).toBe(b)
  })
})

describe('tooling gap → the owner bot, not the owner', () => {
  it('a missing repo folder wakes the owner bot ONCE for all cards; no decision; the folder error is kept', async () => {
    const missing = Object.assign(new Error('repo folder missing'), { code: 'repo_path_missing' })
    const wakes: number[] = []
    const deps = {
      resolveWorkdir: () => { throw missing },
      wakeOwnerBot: (_db: unknown, c: { id: number }) => { wakes.push(c.id); return 900 + wakes.length },
    }
    const a = addCard({ create_pr: 0 })
    const b = addCard({ create_pr: 0 })
    expect(await blocked(a, deps)).toBe(missing)
    expect(await blocked(b, deps)).toBe(missing)
    expect(wakes).toEqual([a])
    expect(openDecisions()).toHaveLength(0)
    // No bot can take it: then it is a decision, still only one.
    getDb().exec('DELETE FROM card_access_gaps; DELETE FROM card_access_waits;')
    const none = { resolveWorkdir: deps.resolveWorkdir, wakeOwnerBot: () => null }
    await blocked(a, none)
    await blocked(b, none)
    expect(openDecisions()).toHaveLength(1)
  })
})

describe('switches and failure', () => {
  it('settings.card_access_preflight_enabled=0 starts every card as before', async () => {
    getDb().exec('DELETE FROM user_github_tokens')
    getDb().prepare(`INSERT INTO settings (key, value) VALUES (?, '0')`).run(pf.PREFLIGHT_SETTING)
    expect(await blocked(addCard())).toBeNull()
    expect(openDecisions()).toHaveLength(0)
  })

  it('a folder error other than "missing" is not an access gap: the spawn handles it as before', async () => {
    const id = addCard({ create_pr: 0 })
    const err = await blocked(id, { resolveWorkdir: () => { throw new Error('boom') } })
    expect(err).toBeNull()
  })
})
