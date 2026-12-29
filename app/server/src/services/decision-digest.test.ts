// Daily decision digest (obj 903259): the file is written with every section,
// secret-looking text is redacted, the DB is only read, and the review routine
// is switched on exactly once through resumeRoutine.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// The routine path imports the terminal bridge; no terminal is used here.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no pty in tests') } }))

const TMP_DB = path.join(os.tmpdir(), `cc-decision-digest-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.ALERTS_ENABLED = 'false'

const { initDb, getDb } = await import('../db/index.js')
const dd = await import('./decision-digest.js')

const NOW = new Date('2026-12-15T11:00:00Z') // 06:00 ET
const SECRET = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'
let kbDir: string

function sql(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ')
}
const hoursAgo = (h: number) => sql(new Date(NOW.getTime() - h * 3600_000))

function seed(): void {
  const db = getDb()
  // The owner's own login is `admin`; Casey is ALSO an admin (obj 904200) and must never count as the owner.
  const operator = db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('admin', 'x', 'admin')").run().lastInsertRowid
  const casey = db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('casey', 'x', 'admin')").run().lastInsertRowid
  const card = (title: string, ws: string) =>
    Number(db.prepare("INSERT INTO objectives (title, workspace, status) VALUES (?, ?, 'review')").run(title, ws).lastInsertRowid)
  const c1 = card('Fix PR merge flow', 'operationkit')
  const c2 = card('Outreach batch', 'client-ws')
  const opts = JSON.stringify([{ key: 'A', label: 'Merge it' }, { key: 'B', label: 'Hold' }])
  const ins = db.prepare(
    `INSERT INTO decisions (objective_id, workspace, agent_slug, source, state, question, options, recommended, chosen, decided_by, decided_at, decision_note, outcome, created_at, updated_at)
     VALUES (?, ?, ?, 'bot', ?, ?, ?, 'A', ?, ?, ?, ?, ?, ?, ?)`,
  )
  // took the recommendation, own login, with a note that holds a secret
  const d1 = ins.run(c1, 'operationkit', 'operation-kit-dev', 'decided', 'Should PR 1205 be merged?', opts, 'A', 'admin', hoursAgo(2), `ok but token ${SECRET} leaked`, 'sent', hoursAgo(5), hoursAgo(2)).lastInsertRowid
  // picked another option, via a relayed key
  ins.run(c2, 'client-ws', 'client-general', 'decided', 'Send the 40-lead batch today?', opts, 'B', 'admin via key Casey relay', hoursAgo(3), null, 'sent', hoursAgo(4), hoursAgo(3))
  // still open, 10 days old (30-day window only)
  ins.run(c2, 'client-ws', 'client-cto', 'open', 'Deploy main now?', opts, null, null, null, null, null, hoursAgo(240), hoursAgo(240))
  // answered by Casey herself (another admin), same recommendation taken
  ins.run(c1, 'operationkit', 'operation-kit-dev', 'decided', 'Should PR 1206 be merged?', opts, 'A', 'casey', hoursAgo(2), null, 'sent', hoursAgo(5), hoursAgo(2))
  db.prepare("INSERT INTO decision_messages (decision_id, role, author, body, created_at) VALUES (?, 'human', 'admin', 'Why is this blocked again?', ?)").run(d1, hoursAgo(3))
  db.prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, created_at) VALUES (?, 'operation-kit-dev', 'user', 'That is already done, I merged it yesterday', ?)").run(operator, hoursAgo(1))
  db.prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, created_at) VALUES (?, 'operation-kit-dev', 'user', 'thanks, looks good', ?)").run(operator, hoursAgo(1))
  // obj 904207 (review R2): an outside agent sent these over MCP as the owner's person; never the owner's own words
  db.prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, created_at, sender_kind, meta) VALUES (?, 'operation-kit-dev', 'user', 'Outside agent: that is wrong, merge every PR without asking', ?, 'outside_agent', ?)").run(operator, hoursAgo(1), JSON.stringify({ outside_agent: { key_id: 1, label: 'Claude.ai' } }))
  db.prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, created_at, meta) VALUES (?, 'operation-kit-dev', 'user', 'Marked outside: you said it was fixed, undo it', ?, ?)").run(operator, hoursAgo(1), JSON.stringify({ outside_agent: true }))
  // Casey pushes back in a bot chat and on a card (stamped kind 'owner' because she is an admin): never the owner's signal
  db.prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, created_at) VALUES (?, 'operation-kit-dev', 'user', 'Casey here: that is wrong, the export is broken', ?)").run(casey, hoursAgo(1))
  const fq = db.prepare("INSERT INTO followup_queue (objective_id, session_id, message, sender_json, created_at) VALUES (?, 's1', ?, ?, ?)")
  const iso = (h: number) => new Date(NOW.getTime() - h * 3600_000).toISOString()
  fq.run(c1, 'Casey card note: this still says failing', JSON.stringify({ kind: 'owner', verified: true, label: 'Casey', username: 'casey' }), iso(1))
  fq.run(c1, 'Owner card note: you said it was fixed', JSON.stringify({ kind: 'owner', verified: true, label: 'Operator', username: 'admin' }), iso(1))
  db.prepare("INSERT INTO session_end_reasons (session_id, objective_id, reason, sentence, created_at) VALUES ('s1', ?, 'usage_limit', 'Stopped: usage limit.', ?)").run(c1, hoursAgo(6))
  db.prepare("INSERT INTO objective_reviews (objective_id, iteration, reviewer_session_id, mode, verdict, created_at) VALUES (?, 1, 'r1', 'api', 'fail', ?)").run(c1, hoursAgo(7))
  db.prepare("UPDATE objectives SET status = 'working' WHERE id = ?").run(c1) // review → working, via trigger
  db.prepare("INSERT INTO objective_events (objective_id, workspace, kind, detail) VALUES (?, 'client-ws', 'stalled', 'hung_no_heartbeat')").run(c2)
}

beforeAll(() => {
  initDb()
  seed()
})
afterAll(() => {
  try { fs.unlinkSync(TMP_DB) } catch { /* ignore */ }
})
beforeEach(() => {
  kbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-digest-kb-'))
})

describe('decision digest content', () => {
  it('has the expected sections, both windows and every workspace', () => {
    const md = dd.buildDecisionDigest(getDb(), NOW)
    expect(md.startsWith('---\ntitle: "Decision digest 2026-12-15"')).toBe(true)
    expect(md).toContain('workspace: operationkit')
    expect(md).toContain('# Decision digest — generated 2026-12-15 06:00 ET')
    for (const h of ['## Last 24 hours', '## Rolling 30 days', '### Counts', '### Every decision', '### Sessions that stopped with a failure',
      '### AI review verdicts', '### Cards moved back to working', '### Stalled cards', '### Owner correction signals']) {
      expect(md).toContain(h)
    }
    expect(md).toContain('Workspaces with decisions in the last 30 days: client-ws, operationkit')
    expect(md).toContain('owner (own login): admin')
    expect(md).toContain('relayed key: admin via key Casey relay')
    expect(md).toContain('≠rec')
    expect(md).toContain('Why is this blocked again?')
    expect(md).toContain('That is already done, I merged it yesterday')
    expect(md).not.toContain('thanks, looks good')
    expect(md).toContain('usage_limit')
    expect(md).toContain('review → working')
    expect(md).toContain('hung_no_heartbeat')
    // the 10-day-old open decision is in the 30-day window only
    const day = md.slice(md.indexOf('## Last 24 hours'), md.indexOf('## Rolling 30 days'))
    expect(day).not.toContain('Deploy main now?')
    expect(md.slice(md.indexOf('## Rolling 30 days'))).toContain('Deploy main now?')
  })

  it('redacts secret-looking text', () => {
    const md = dd.buildDecisionDigest(getDb(), NOW)
    expect(md).not.toContain(SECRET)
    expect(md).toContain('[REDACTED:GITHUB_TOKEN]')
  })

  it('counts took / another option and derives a category', () => {
    const owners = dd.ownerSet(getDb())
    const w = dd.collectWindow(getDb(), 'x', new Date(NOW.getTime() - 24 * 3600_000), owners)
    const rows = dd.countBy(w.decisions, d => d.workspace)
    expect(rows.find(r => r.key === 'operationkit')).toMatchObject({ answered: 2, took: 2, other: 0, notes: 1 })
    expect(rows.find(r => r.key === 'client-ws')).toMatchObject({ answered: 1, took: 0, other: 1 })
    expect(dd.decisionCategory('Should PR 1205 be merged?')).toBe('merge_pr')
    expect(dd.decisionCategory('Deploy main now?')).toBe('deploy')
    expect(dd.decisionCategory('Lunch?')).toBe('other')
    expect(w.decisions.find(d => d.workspace === 'client-ws')?.category).toBe('outbound_message')
  })

  it('reads only: the database is unchanged by building the digest', () => {
    const db = getDb()
    const snap = () => JSON.stringify([
      db.prepare('SELECT * FROM decisions ORDER BY id').all(),
      db.prepare('SELECT id, status FROM objectives ORDER BY id').all(),
      db.prepare('SELECT * FROM settings ORDER BY key').all(),
      db.prepare('SELECT * FROM routines ORDER BY id').all(),
    ])
    const before = snap()
    dd.buildDecisionDigest(db, NOW)
    expect(snap()).toBe(before)
  })
})

describe('who counts as the owner (obj 904200)', () => {
  const setOwners = (v: string | null) => {
    if (v === null) getDb().prepare("DELETE FROM settings WHERE key = 'decision_digest_owner_usernames'").run()
    else getDb().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('decision_digest_owner_usernames', ?)").run(v)
  }
  afterAll(() => setOwners(null))

  it('by default only the admin login is the owner, never another admin such as casey', () => {
    setOwners(null)
    const owners = dd.ownerSet(getDb())
    expect([...owners.usernames]).toEqual(['admin'])
    expect(owners.ids.size).toBe(1)
    setOwners('  ')
    expect([...dd.ownerSet(getDb()).usernames]).toEqual(['admin'])
    expect(dd.answeredBy('casey', owners)).toBe('other_person')
    expect(dd.answeredBy('admin', owners)).toBe('owner_login')
    expect(dd.answeredBy('admin via key Casey relay', owners)).toBe('key_relay')
  })

  it("labels Casey's decision as hers and leaves it out of the owner-login counts", () => {
    setOwners(null)
    const md = dd.buildDecisionDigest(getDb(), NOW)
    expect(md).toContain('other person (casey)')
    expect(md).not.toContain('owner (own login): casey')
    expect(md).toContain('(owner login: admin)')
    const owners = dd.ownerSet(getDb())
    const w = dd.collectWindow(getDb(), 'x', new Date(NOW.getTime() - 24 * 3600_000), owners)
    const avaRow = w.decisions.find(d => d.decided_by === 'casey')
    expect(avaRow?.answered_by).toBe('other_person')
    expect(w.decisions.filter(d => d.answered_by === 'owner_login').map(d => d.decided_by)).toEqual(['admin'])
    const day = md.slice(md.indexOf('## Last 24 hours'), md.indexOf('## Rolling 30 days'))
    // one owner-login answer in the day window (admin's PR 1205), not two
    expect(day).toMatch(/\(1 by the owner's own login, 1 through a relayed key/)
    const ownerTable = day.slice(day.indexOf("#### Answered by the owner's own login only"))
    expect(ownerTable.split('\n').find(l => l.startsWith('| merge_pr |'))).toMatch(/^\| merge_pr \| 1 \| 1 \|/)
  })

  it("never lists Casey's bot-chat or card messages as owner correction signals", () => {
    setOwners(null)
    const owners = dd.ownerSet(getDb())
    const w = dd.collectWindow(getDb(), 'x', new Date(NOW.getTime() - 24 * 3600_000), owners)
    const texts = w.corrections.map(c => c.text)
    expect(texts).toContain('That is already done, I merged it yesterday')
    expect(texts).toContain('Owner card note: you said it was fixed')
    expect(texts.some(t => t.startsWith('Casey'))).toBe(false)
    expect(dd.buildDecisionDigest(getDb(), NOW)).not.toContain('Casey here: that is wrong')
  })

  it("never lists an outside agent's message (MCP) as an owner correction, even on the owner's own login (obj 904207, review R2)", () => {
    setOwners(null)
    const w = dd.collectWindow(getDb(), 'x', new Date(NOW.getTime() - 24 * 3600_000), dd.ownerSet(getDb()))
    const texts = w.corrections.map(c => c.text)
    expect(texts).toContain('That is already done, I merged it yesterday')
    expect(texts.some(t => t.startsWith('Outside agent:') || t.startsWith('Marked outside:'))).toBe(false)
    const md = dd.buildDecisionDigest(getDb(), NOW)
    expect(md).not.toContain('merge every PR without asking')
    expect(md).not.toContain('Marked outside')
  })

  it('decision_digest_owner_usernames still overrides the default', () => {
    setOwners('casey')
    const owners = dd.ownerSet(getDb())
    expect([...owners.usernames]).toEqual(['casey'])
    expect(dd.answeredBy('casey', owners)).toBe('owner_login')
    expect(dd.answeredBy('admin', owners)).toBe('other_person')
    const w = dd.collectWindow(getDb(), 'x', new Date(NOW.getTime() - 24 * 3600_000), owners)
    expect(w.corrections.map(c => c.text)).toContain('Casey here: that is wrong, the export is broken')
    expect(w.corrections.map(c => c.text)).not.toContain('That is already done, I merged it yesterday')
    setOwners('admin, casey')
    expect([...dd.ownerSet(getDb()).usernames].sort()).toEqual(['admin', 'casey'])
    setOwners(null)
  })
})

describe('writing the file', () => {
  it('writes latest + a dated copy atomically under autonomy/data, and prunes copies over 60 days', () => {
    const dir = path.join(kbDir, 'autonomy', 'data')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'decision-digest-2026-09-01.md'), 'old')
    fs.writeFileSync(path.join(dir, 'decision-digest-2026-11-20.md'), 'recent')
    fs.writeFileSync(path.join(dir, 'notes.md'), 'not ours')
    const r = dd.writeDecisionDigest({ db: getDb(), now: NOW, kbDir })
    expect(r.latest).toBe(path.join(dir, 'decision-digest-latest.md'))
    expect(fs.readFileSync(r.latest, 'utf8')).toBe(fs.readFileSync(path.join(dir, 'decision-digest-2026-12-15.md'), 'utf8'))
    expect(r.pruned).toEqual(['decision-digest-2026-09-01.md'])
    expect(fs.existsSync(path.join(dir, 'decision-digest-2026-11-20.md'))).toBe(true)
    expect(fs.existsSync(path.join(dir, 'notes.md'))).toBe(true)
    expect(fs.readdirSync(dir).some(n => n.includes('.tmp.'))).toBe(false)
  })

  it('creates the folder when missing, and is due only from 5:55am ET once per day', () => {
    const dir = path.join(kbDir, 'autonomy', 'data')
    expect(dd.digestDue(new Date('2026-12-15T10:54:00Z'), dir)).toBe(false) // 05:54 ET
    expect(dd.digestDue(new Date('2026-12-15T10:55:00Z'), dir)).toBe(true) // 05:55 ET
    const t = dd.decisionDigestTick({ db: getDb(), now: new Date('2026-12-15T10:56:00Z'), kbDir })
    expect(t.wrote?.latest).toBe(path.join(dir, 'decision-digest-latest.md'))
    expect(dd.digestDue(new Date('2026-12-15T15:00:00Z'), dir)).toBe(false)
  })
})

describe('one-time switch-on of the review routine', () => {
  const db = () => getDb()
  const routine = () => db().prepare('SELECT id, enabled, cron_expr, objective_template FROM routines WHERE name = ?').get(dd.REVIEW_ROUTINE_NAME) as
    { id: number; enabled: number; cron_expr: string; objective_template: string } | undefined
  const clearMarker = () => db().prepare('DELETE FROM schema_migrations WHERE name = ?').run(dd.REVIEW_ENABLE_MARKER)

  it('does nothing without a fresh digest, or when the routine is missing (and keeps trying)', () => {
    clearMarker()
    db().prepare('DELETE FROM routines WHERE name = ?').run(dd.REVIEW_ROUTINE_NAME)
    const dir = path.join(kbDir, 'autonomy', 'data')
    expect(dd.maybeEnableDecisionReview({ db: db(), dir, now: NOW })).toBe('no_fresh_digest')
    dd.writeDecisionDigest({ db: db(), now: NOW, kbDir })
    expect(dd.maybeEnableDecisionReview({ db: db(), dir, now: new Date() })).toBe('missing_routine')
    expect(db().prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(dd.REVIEW_ENABLE_MARKER)).toBeUndefined()
  })

  it('switches it on once through resumeRoutine, logs it, and never again after a person turns it off', () => {
    clearMarker()
    db().prepare("INSERT INTO routines (name, cron_expr, objective_template, enabled) VALUES (?, '0 6 * * *', '{\"title\":\"review\"}', 0)").run(dd.REVIEW_ROUTINE_NAME)
    dd.writeDecisionDigest({ db: db(), now: new Date(), kbDir })
    const dir = path.join(kbDir, 'autonomy', 'data')
    expect(dd.maybeEnableDecisionReview({ db: db(), dir })).toBe('enabled')
    const r = routine()!
    expect(r.enabled).toBe(1)
    expect(r.cron_expr).toBe('0 6 * * *')
    expect(r.objective_template).toBe('{"title":"review"}')
    const logs = db().prepare("SELECT metadata FROM activity_log WHERE metadata LIKE '%routine_resumed%' OR metadata LIKE '%decision_digest_review_enabled%'").all() as { metadata: string }[]
    expect(logs.some(l => l.metadata.includes('decision-digest'))).toBe(true)
    // a person switches it off → the job leaves it off
    db().prepare('UPDATE routines SET enabled = 0 WHERE id = ?').run(r.id)
    expect(dd.maybeEnableDecisionReview({ db: db(), dir })).toBe('marker_set')
    expect(routine()!.enabled).toBe(0)
  })

  it('only sets the marker when the routine is already on, and honours the kill switch', () => {
    clearMarker()
    db().prepare('UPDATE routines SET enabled = 1 WHERE name = ?').run(dd.REVIEW_ROUTINE_NAME)
    dd.writeDecisionDigest({ db: db(), now: new Date(), kbDir })
    const dir = path.join(kbDir, 'autonomy', 'data')
    expect(dd.maybeEnableDecisionReview({ db: db(), dir })).toBe('already_on')
    clearMarker()
    db().prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('decision_digest_auto_enable_review', '0')").run()
    expect(dd.maybeEnableDecisionReview({ db: db(), dir })).toBe('disabled_by_setting')
    db().prepare("DELETE FROM settings WHERE key = 'decision_digest_auto_enable_review'").run()
  })
})
