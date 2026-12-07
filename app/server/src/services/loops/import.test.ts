// obj 902225 — import the old loops (docs/design/LOOPS.md §12.2): the dry run per bot,
// the ONE decision, the apply that creates the loops, the old operator to-dos listed
// (never imported unless picked), the Knowledge base update loop made first, and vault
// files that are only ever read.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-loops-import-test-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-loops-import'
process.env.TRANSCRIPT_DIR = TMP
process.env.DOC_INGEST_KB_DIR = path.join(TMP, 'kbroot')

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('node-pty is not available in loop import tests') } }))
vi.mock('../session-manager.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../session-manager.js')>()),
  sendFollowUp: vi.fn(),
  getSessionState: () => 'review',
  stopSession: vi.fn(async () => {}),
}))

const { getDb, initDb } = await import('../../db/index.js')
const imp = await import('./import.js')
const { default: decisionsRouter } = await import('../../routes/decisions.js')
const { recordChoice, getDecision } = await import('../decisions.js')
const { parseOpenLines, cardTokens, buildImportProposal, raiseLoopImport, maybeApplyLoopImport, selectionFor, namedKeys, chunkLines, proposalLines, KB_UPDATE_EXAMPLE } = imp

type Db = ReturnType<typeof getDb>
let db: Db
const WS = 'operationkit'
const KB = path.join(TMP, 'vault')
const DEV_FILE = `workspaces/${WS}/bots/operation-kit-dev/open-loops.md`
const GHOST_FILE = `workspaces/${WS}/bots/ghost-bot/open-loops.md`
const BOTS = { installedBotSlugs: () => ['operation-kit-dev', 'operation-kit'], botMayUseWorkspace: () => true }
const CHAT_BOTS = { chatBots: [{ slug: 'operation-kit-dev', name: 'Operation Kit Dev' }, { slug: 'operation-kit', name: 'Operation Kit' }] }
const OPERATOR = 1

function card(id: number, title: string, o: { parent?: number | null; status?: string; bot?: string | null; goal?: string; workspace?: string } = {}): number {
  db.prepare('INSERT INTO objectives (id, title, status, type, workspace, parent_id, agent_context, completion_goal) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, title, o.status ?? 'working', 'task', o.workspace ?? WS, o.parent ?? null, o.bot === undefined ? 'operation-kit-dev' : o.bot, o.goal ?? null)
  return id
}
function write(rel: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(KB, rel)), { recursive: true })
  fs.writeFileSync(path.join(KB, rel), text)
}
function vaultFingerprint(): string {
  const h = crypto.createHash('sha256')
  const walk = (d: string) => {
    for (const f of fs.readdirSync(d).sort()) {
      const p = path.join(d, f)
      const st = fs.lstatSync(p)
      if (st.isDirectory()) walk(p)
      else h.update(`${p}|${st.mtimeMs}|${st.size}|`).update(fs.readFileSync(p))
    }
  }
  walk(KB)
  return h.digest('hex')
}
const setLoops = (v: '0' | '1') =>
  db.prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(v)
const count = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n
const opts = (extra: Record<string, unknown> = {}) => ({ workspace: WS, kbRoot: KB, bots: BOTS, cardOwner: CHAT_BOTS, oldLoopsWorkspace: 'operator', ...extra })

const DEV_LIST = [
  '# Operation Kit Dev: open loops',
  '',
  'One list of everything still open. Mentions #500 in the intro, which is not a list item.',
  '',
  '## Waiting on Operator',
  '',
  '145. **PR 991 needs a deploy** (#700100 done, review card #700102 needs an accept). Waiting on: Operator.',
  '133. **Usage chip** (#700201, item 2). Public PR #159 is separate. Waiting on: Operator.',
  '4. **Switch on Merge without asking** (no card). Waiting on: Operator.',
  '',
  '## Waiting on Dev',
  '',
  '- **Memory redesign child** (#902183) is in review.',
  '- **Finished thing** (#700300 done).',
  '',
  '## Closed',
  '',
  '1. **Old closed loop** (#700201) closed on 11-20.',
  '',
].join('\n')

beforeAll(() => {
  initDb()
  db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin'), (2, 'member', 'x', 'member')").run()
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('operationkit', 'Operation Kit')").run()
  db.prepare("INSERT INTO user_workspaces (user_id, workspace, role) VALUES (2, 'operationkit', 'member')").run()
  // Group 1: a tree whose root the bot owns, with an open child.
  card(700100, 'Fix card sessions that cannot read the KB', { status: 'done', goal: 'Card sessions read and save the KB.' })
  card(700102, 'Review: accept the KB fix', { parent: 700100, status: 'review' })
  card(700103, 'KB fix follow-up', { parent: 700102, status: 'queue' })
  // Group 2: a single open card.
  card(700201, 'Always show usage in the app chrome')
  // Done card only: a line naming it has no group.
  card(700300, 'Finished thing', { status: 'done' })
  // Another bot's open card: never in Dev's proposal.
  card(700400, 'Operation Kit card', { bot: 'operation-kit' })
  // Another workspace: invisible to this run.
  card(700500, 'Elsewhere', { workspace: 'your-org' })
  // The Knowledge base update example: 902177 + 902180–902191 (+ a cancelled duplicate under 902177) + the calls card.
  card(KB_UPDATE_EXAMPLE.parentCard, 'Memory redesign: event-log memory', { goal: 'The event log is the source of truth.' })
  for (const id of KB_UPDATE_EXAMPLE.childCards) card(id, `Memory child ${id}`, { parent: KB_UPDATE_EXAMPLE.parentCard, status: id % 2 ? 'done' : 'working' })
  card(902192, 'Duplicate child', { parent: KB_UPDATE_EXAMPLE.parentCard, status: 'cancelled' })
  card(901900, 'Calls and recordings into the knowledge base', { status: 'done' })

  write(DEV_FILE, DEV_LIST)
  write(GHOST_FILE, '## Open\n- **Ghost** (#700201)\n')
  write('workspaces/operator/loops/acme-send-proposal.md', '---\ntitle: "Send Acme the proposal"\nstatus: queued\nparty: Acme\ndue: 2026-12-10\n---\n\nBody with details.\n')
  write('workspaces/operator/loops/team-hire-designer.md', '---\ntitle: Hire a designer\nstatus: open\nproject: example\n---\n')
  write('workspaces/operator/loops/bob-old-thing.md', '---\ntitle: Old thing\nstatus: done\n---\n')
})

beforeEach(() => {
  db.exec('DELETE FROM loop_import_runs; DELETE FROM loop_cards; DELETE FROM loop_bots; DELETE FROM decisions; DELETE FROM loops')
  setLoops('0')
})

describe('parsing the old list', () => {
  it('takes list items outside a Closed section, with their line numbers', () => {
    const lines = parseOpenLines(DEV_LIST)
    expect(lines.map(l => l.line)).toEqual([7, 8, 9, 13, 14])
    expect(lines[0].section).toBe('Waiting on Operator')
    expect(lines.some(l => l.text.includes('Old closed loop'))).toBe(false)
  })

  it('reads #N as a card, never a PR or public issue number', () => {
    expect(cardTokens('(#700201, item 2). Public PR #159 is separate')).toEqual([700201])
    expect(cardTokens('issue #12 and #34 and pull #56')).toEqual([34])
  })
})

describe('the dry run', () => {
  it('groups the bot\'s open owned cards by top parent, matches lines by card number, writes nothing', () => {
    const before = vaultFingerprint()
    const p = buildImportProposal(db, opts())
    expect(count('SELECT COUNT(*) AS n FROM loops')).toBe(0)
    expect(count('SELECT COUNT(*) AS n FROM loop_import_runs')).toBe(0)
    expect(vaultFingerprint()).toBe(before)

    const dev = p.bots.find(b => b.bot === 'operation-kit-dev')!
    expect(dev.refused).toBeNull()
    expect(dev.loops.map(l => [l.key, l.root_card_id, l.card_ids])).toEqual([
      ['P1', 700100, [700102, 700103]],
      ['P2', 700201, [700201]],
    ])
    const p1 = dev.loops[0]
    expect(p1.title).toBe('Fix card sessions that cannot read the KB')
    expect(p1.goal).toBe('Card sessions read and save the KB.')
    expect(p1.lines.map(l => l.line)).toEqual([7])
    expect(p1.origin_ref).toBe(`import:${DEV_FILE}#L7`)
    expect(p1.origin_excerpt).toContain('PR 991 needs a deploy')
    expect(dev.loops[1].goal).toBe('Card #700201 is done: Always show usage in the app chrome')
    // Lines that name no card are listed, not imported.
    expect(dev.lines_without_card.map(l => l.line)).toEqual([9])
    // A done card with no open group: listed.
    expect(dev.lines_without_group.map(l => l.line)).toEqual([14])
    // A KB child: covered by the Knowledge base update loop, and never in a P group.
    expect(dev.lines_covered.map(l => l.line)).toEqual([13])
    expect(p.bots.flatMap(b => b.loops).some(l => l.card_ids.some(id => id >= 902177))).toBe(false)
    // Another bot's card and another workspace's card are not Dev's.
    expect(dev.loops.flatMap(l => l.card_ids)).not.toContain(700400)
    expect(dev.loops.flatMap(l => l.card_ids)).not.toContain(700500)
  })

  it('lists a folder whose bot is not installed, without proposing anything for it', () => {
    const p = buildImportProposal(db, opts())
    const ghost = p.bots.find(b => b.bot === 'ghost-bot')!
    expect(ghost.refused).toMatch(/not installed/)
    expect(ghost.loops).toEqual([])
    expect(ghost.lines_without_group.map(l => l.line)).toEqual([2])
  })

  it('lists the open operator to-dos as M numbers (done ones left out)', () => {
    const p = buildImportProposal(db, opts())
    expect(p.old_todos.map(t => [t.key, t.title, t.status])).toEqual([
      ['M1', 'Send Acme the proposal', 'queued'],
      ['M2', 'Hire a designer', 'open'],
    ])
    expect(p.old_todos[0]).toMatchObject({ party: 'Acme', due: '2026-12-10', path: 'workspaces/operator/loops/acme-send-proposal.md', line: 2 })
    expect(buildImportProposal(db, opts({ oldLoopsWorkspace: null })).old_todos).toEqual([])
  })

  it('plans the Knowledge base update loop: 902177, 902180–902191 and the one calls card found by title', () => {
    const kb = buildImportProposal(db, opts()).kb_example
    expect(kb.skipped).toBeNull()
    expect(kb.owner_bot).toBe('operation-kit-dev')
    expect(kb.card_ids).toEqual([901900, 902177, ...KB_UPDATE_EXAMPLE.childCards])
    expect(kb.calls_card).toMatchObject({ id: 901900, reason: 'found by title (one candidate)' })
    expect(kb.goal).toBe('The event log is the source of truth.')
    expect(buildImportProposal(db, opts({ callsCard: 'none' })).kb_example.card_ids).not.toContain(901900)
  })

  it('renders every P and M line, each M with its "start a loop for this" pick', () => {
    const text = proposalLines(buildImportProposal(db, opts())).join('\n')
    expect(text).toMatch(/^P1 · Fix card sessions/m)
    expect(text).toMatch(/M1 · Send Acme the proposal \(with Acme, due 2026-12-10\) · start a loop for this: answer M1/)
    expect(text).toMatch(/L9 names no card \(not imported\)/)
    for (const c of chunkLines(text.split('\n'), 120)) expect(c.length).toBeLessThanOrEqual(120)
  })
})

describe('raising the ONE decision', () => {
  it('refuses while loops are switched off, and writes nothing', () => {
    const r = raiseLoopImport(db, { ...opts(), requestedByUserId: OPERATOR })
    expect(r).toMatchObject({ ok: false, code: 'loops_disabled' })
    expect(count('SELECT COUNT(*) AS n FROM loops')).toBe(0)
    expect(count('SELECT COUNT(*) AS n FROM decisions')).toBe(0)
  })

  it('makes the Knowledge base update loop first, then the import loop with the list, and ONE loop decision', () => {
    setLoops('1')
    const before = vaultFingerprint()
    const r = raiseLoopImport(db, { ...opts(), requestedByUserId: OPERATOR, originCard: KB_UPDATE_EXAMPLE.childCards[0] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(vaultFingerprint()).toBe(before)

    const loops = db.prepare('SELECT * FROM loops ORDER BY id').all() as any[]
    expect(loops).toHaveLength(2)
    const [kb, imp] = loops
    expect(kb.id).toBe(r.kb_loop_id)
    expect(kb).toMatchObject({ title: 'Knowledge base update', owner_bot: 'operation-kit-dev', requested_by_user_id: OPERATOR, origin_kind: 'card', origin_ref: 'card:902177', state: 'open' })
    const kbCards = (db.prepare('SELECT objective_id FROM loop_cards WHERE loop_id = ? ORDER BY objective_id').all(kb.id) as any[]).map(x => x.objective_id)
    expect(kbCards).toEqual([901900, 902177, ...KB_UPDATE_EXAMPLE.childCards, 902192])

    expect(imp.id).toBe(r.import_loop_id)
    expect(imp.owner_bot).toBe('operation-kit-dev')
    const updates = (db.prepare("SELECT body FROM loop_events WHERE loop_id = ? AND kind = 'update' ORDER BY id").all(imp.id) as any[]).map(x => x.body).join('\n')
    expect(updates).toMatch(/P1 · Fix card sessions/)
    expect(updates).toMatch(/M2 · Hire a designer/)

    const decisions = db.prepare('SELECT * FROM decisions').all() as any[]
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toMatchObject({ id: r.decision_id, objective_id: null, loop_id: imp.id, state: 'open', agent_slug: 'operation-kit-dev', incomplete: 0 })
    const options = JSON.parse(decisions[0].options)
    expect(options.map((o: any) => o.key)).toEqual(['A', 'B'])

    // A second raise reuses the open run: still one decision.
    const again = raiseLoopImport(db, { ...opts(), requestedByUserId: OPERATOR })
    expect(again).toMatchObject({ ok: true, reused: true, run_id: r.run_id, decision_id: r.decision_id })
    expect(count('SELECT COUNT(*) AS n FROM decisions')).toBe(1)
  })

  it('a run whose decision was withdrawn does not block a new raise', () => {
    setLoops('1')
    const r = raiseLoopImport(db, { ...opts(), requestedByUserId: OPERATOR })
    if (!r.ok) throw new Error(r.error)
    db.prepare("UPDATE decisions SET state = 'withdrawn' WHERE id = ?").run(r.decision_id)
    const again = raiseLoopImport(db, { ...opts(), requestedByUserId: OPERATOR })
    expect(again).toMatchObject({ ok: true, reused: false, kb_loop_id: r.kb_loop_id })
    expect((db.prepare('SELECT state FROM loop_import_runs WHERE id = ?').get(r.run_id) as any).state).toBe('failed')
  })

  it('refuses when the calls-and-recordings card is ambiguous until it is named', () => {
    setLoops('1')
    card(901901, 'Second calls recording card', { status: 'done' })
    try {
      const r = raiseLoopImport(db, { ...opts(), requestedByUserId: OPERATOR })
      expect(r).toMatchObject({ ok: false, code: 'calls_card_unresolved' })
      expect(count('SELECT COUNT(*) AS n FROM loops')).toBe(0)
      expect(raiseLoopImport(db, { ...opts({ callsCard: 901900 }), requestedByUserId: OPERATOR }).ok).toBe(true)
    } finally {
      db.prepare('DELETE FROM objectives WHERE id = 901901').run()
    }
  })
})

describe('choosing', () => {
  it('maps A / B / own answer / deny onto P and M numbers', () => {
    const p = buildImportProposal(db, opts())
    expect(selectionFor(p, 'A', null)).toEqual({ loops: ['P1', 'P2'], todos: [] })
    expect(selectionFor(p, 'A', 'also m2 please')).toEqual({ loops: ['P1', 'P2'], todos: ['M2'] })
    expect(selectionFor(p, 'B', null)).toEqual({ loops: ['P1', 'P2'], todos: ['M1', 'M2'] })
    expect(selectionFor(p, 'own', 'P2, M1 and P9')).toEqual({ loops: ['P2'], todos: ['M1'] })
    expect(selectionFor(p, 'deny', 'P1')).toEqual({ loops: [], todos: [] })
    expect(namedKeys('P-3 m 4')).toEqual({ loops: ['P3'], todos: ['M4'] })
  })
})

function raised() {
  setLoops('1')
  const r = raiseLoopImport(db, { ...opts(), requestedByUserId: OPERATOR })
  if (!r.ok) throw new Error(r.error)
  return r
}
function decide(id: number, choice: string, note: string | null = null) {
  const d = recordChoice(db, id, { choice, by: 'operator', note })
  return maybeApplyLoopImport(db, d, { userId: OPERATOR })
}

describe('applying the decision', () => {
  it('A + "M1" creates the proposed loops with origin import and the picked old to-do', () => {
    const r = raised()
    const before = vaultFingerprint()
    const res = decide(r.decision_id, 'A', 'M1 too')
    expect(res?.outcome).toBe('recorded')
    expect(res?.outcome_text).toMatch(/Created 3 loop\(s\)/)
    expect(vaultFingerprint()).toBe(before)

    const made = db.prepare("SELECT * FROM loops WHERE origin_kind = 'import' ORDER BY id").all() as any[]
    expect(made.map(l => [l.title, l.owner_bot, l.origin_ref, l.requested_by_user_id])).toEqual([
      ['Fix card sessions that cannot read the KB', 'operation-kit-dev', `import:${DEV_FILE}#L7`, OPERATOR],
      ['Always show usage in the app chrome', 'operation-kit-dev', `import:${DEV_FILE}#L8`, OPERATOR],
      ['Send Acme the proposal', 'operation-kit-dev', 'import:workspaces/operator/loops/acme-send-proposal.md#L2', OPERATOR],
    ])
    const p1cards = (db.prepare('SELECT objective_id FROM loop_cards WHERE loop_id = ? ORDER BY objective_id').all(made[0].id) as any[]).map(x => x.objective_id)
    expect(p1cards).toEqual([700102, 700103])
    expect(made[0].origin_excerpt).toContain('PR 991 needs a deploy')

    const run = db.prepare('SELECT state, result_json FROM loop_import_runs WHERE id = ?').get(r.run_id) as any
    expect(run.state).toBe('applied')
    expect(getDecision(db, r.decision_id)).toMatchObject({ state: 'decided', outcome: 'recorded' })
    const answered = db.prepare("SELECT body FROM loop_events WHERE loop_id = ? AND kind = 'decision_answered'").all(r.import_loop_id) as any[]
    expect(answered).toHaveLength(1)

    // Applying again changes nothing.
    const again = maybeApplyLoopImport(db, getDecision(db, r.decision_id)!, { userId: OPERATOR })
    expect(again?.outcome_text).toMatch(/Created 3/)
    expect(count("SELECT COUNT(*) AS n FROM loops WHERE origin_kind = 'import'")).toBe(3)
  })

  it('an own answer creates exactly the numbers it names', () => {
    const r = raised()
    decide(r.decision_id, 'own', 'Only P2 and M2')
    expect((db.prepare("SELECT title FROM loops WHERE origin_kind = 'import' ORDER BY id").all() as any[]).map(x => x.title))
      .toEqual(['Always show usage in the app chrome', 'Hire a designer'])
  })

  it('deny imports nothing; the two loops made at raise time stay', () => {
    const r = raised()
    const res = decide(r.decision_id, 'deny')
    expect(res?.outcome_text).toBe('Nothing was imported, as you chose.')
    expect(count("SELECT COUNT(*) AS n FROM loops WHERE origin_kind = 'import'")).toBe(0)
    expect(count('SELECT COUNT(*) AS n FROM loops')).toBe(2)
    expect((db.prepare('SELECT state FROM loop_import_runs WHERE id = ?').get(r.run_id) as any).state).toBe('declined')
  })

  it('a card linked to a loop since the dry run is left where it is', () => {
    const r = raised()
    db.prepare("INSERT INTO loop_cards (objective_id, loop_id, linked_by) VALUES (700201, ?, 'user:1')").run(r.kb_loop_id)
    const res = decide(r.decision_id, 'A')
    expect(res?.outcome_text).toMatch(/Created 1 loop\(s\).*1 not made/)
  })

  it('refuses to apply when loops were switched off after the raise', () => {
    const r = raised()
    setLoops('0')
    const res = decide(r.decision_id, 'A')
    expect(res).toMatchObject({ outcome: 'failed', outcome_text: 'Nothing was imported: loops are switched off.' })
    expect(count("SELECT COUNT(*) AS n FROM loops WHERE origin_kind = 'import'")).toBe(0)
  })

  it('leaves every other decision to the normal apply path', () => {
    const r = raised()
    const d = recordChoice(db, r.decision_id, { choice: 'A', by: 'operator', note: null })
    db.prepare('UPDATE loop_import_runs SET decision_id = NULL').run()
    expect(maybeApplyLoopImport(db, d, { userId: OPERATOR })).toBeNull()
  })
})

describe('the decide route applies it (POST /api/decisions/:id/decide)', () => {
  let server: http.Server
  let base: string
  beforeAll(async () => {
    const app = express()
    app.use(express.json())
    app.use(cookieParser())
    app.use('/api/decisions', decisionsRouter)
    server = http.createServer(app)
    await new Promise<void>(resolve => server.listen(0, resolve))
    const addr = server.address()
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  })
  afterAll(() => new Promise<void>(resolve => server.close(() => resolve())))

  it('the owner picks B in the browser and the loops exist', async () => {
    const r = raised()
    const cookie = `token=${jwt.sign({ id: OPERATOR, username: 'operator', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
    const res = await fetch(`${base}/api/decisions/${r.decision_id}/decide`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ choice: 'B' }),
    })
    const json = await res.json() as any
    expect(res.status).toBe(200)
    expect(json.outcome).toBe('recorded')
    expect(json.outcome_text).toMatch(/Created 4 loop\(s\)/)
    expect(count("SELECT COUNT(*) AS n FROM loops WHERE origin_kind = 'import'")).toBe(4)
  })
})
