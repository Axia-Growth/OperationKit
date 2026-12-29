// Decision digest size (obj 904210): a flood of decisions that were withdrawn
// without being asked is one grouped row, never 1,000 full rows; answered and
// open decisions keep their full rows; the Counts tables still count everything;
// and the file stays under the size guard.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no pty in tests') } }))

const TMP_DB = path.join(os.tmpdir(), `cc-decision-digest-flood-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.ALERTS_ENABLED = 'false'

const { initDb, getDb } = await import('../db/index.js')
const dd = await import('./decision-digest.js')

const NOW = new Date('2026-12-16T11:00:00Z') // 06:00 ET
const FLOOD = 1000
const FLOOD_Q = 'Deploy these 1 commit(s) to the live server along with the loop\'s merges?'
const FLOOD_REASON = 'Not asked: a saved answer for this workspace covers it (#32): Deploy anyway. The loop deploys main on its next pass.'
const COUNTS_HEADER = '| | answered | took recommendation | picked another option | own answer | with a note | still open | withdrawn |'

const sql = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ')
const minutesAgo = (m: number) => sql(new Date(NOW.getTime() - m * 60_000))
const hoursAgo = (h: number) => minutesAgo(h * 60)
const section = (md: string, from: string, to: string) => md.slice(md.indexOf(from), md.indexOf(to, md.indexOf(from) + from.length))
const dayOf = (md: string) => section(md, '## Last 24 hours', '## Rolling 30 days')
const monthOf = (md: string) => md.slice(md.indexOf('## Rolling 30 days'))
const everyDecision = (win: string) => section(win, '### Every decision', '### Sessions that stopped with a failure')
const counts = (win: string) => section(win, '### Counts', '### Every decision')
/** Full rows of the "Every decision" table: their decision ids. */
const fullRowIds = (win: string) => {
  const table = everyDecision(win)
  const end = table.indexOf('#### Grouped rows')
  return (end < 0 ? table : table.slice(0, end)).split('\n').map(l => /^\| (\d+) \|/.exec(l)?.[1]).filter(Boolean).map(Number)
}
const groupedRows = (win: string) => {
  const table = everyDecision(win)
  const at = table.indexOf('#### Grouped rows')
  return at < 0 ? [] : table.slice(at).split('\n').filter(l => /^\| \d+ x \|/.test(l))
}

const ids = { answered: [] as number[], open: [] as number[], seen: 0, flood: [] as number[] }

function seed(): void {
  const db = getDb()
  db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('admin', 'x', 'admin')").run()
  const card = Number(db.prepare("INSERT INTO objectives (title, workspace, status) VALUES ('Deploy held', 'operationkit', 'done')").run().lastInsertRowid)
  const opts = JSON.stringify([{ key: 'A', label: 'Deploy anyway' }, { key: 'B', label: 'Hold' }])
  const ins = db.prepare(
    `INSERT INTO decisions (objective_id, workspace, agent_slug, source, state, flags, question, options, recommended, chosen, decided_by, decided_at, decision_note, outcome, withdrawn_reason, created_at, updated_at)
     VALUES (?, 'operationkit', ?, ?, ?, ?, ?, ?, 'A', ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const add = (o: { slug?: string | null; source?: string; state: string; flags?: string | null; q: string; chosen?: string | null; by?: string | null; decidedAt?: string | null; note?: string | null; outcome?: string | null; reason?: string | null; at: string }) =>
    Number(ins.run(card, o.slug ?? null, o.source ?? 'bot', o.state, o.flags ?? null, o.q, opts, o.chosen ?? null, o.by ?? null, o.decidedAt ?? null, o.note ?? null, o.outcome ?? null, o.reason ?? null, o.at, o.at).lastInsertRowid)
  // The real answers and open asks come FIRST (lowest ids): "newest 1000 of any kind" would lose them.
  ids.answered.push(add({ slug: 'operation-kit-dev', state: 'decided', q: 'Should PR 1205 be merged?', chosen: 'A', by: 'admin', decidedAt: hoursAgo(20), note: 'Merge it, the branch is fine', outcome: 'sent', at: hoursAgo(22) }))
  ids.answered.push(add({ slug: 'operation-kit-dev', state: 'decided', q: 'Send the weekly report email to the client?', chosen: 'B', by: 'admin', decidedAt: hoursAgo(19), outcome: 'sent', at: hoursAgo(21) }))
  ids.answered.push(add({ slug: 'operation-kit-dev', state: 'decided', q: 'Deploy main now so the access fix goes live?', chosen: 'A', by: 'admin via key Dev relay', decidedAt: hoursAgo(18), outcome: 'deploy_queued', at: hoursAgo(20) }))
  ids.open.push(add({ slug: 'operation-kit-dev', state: 'open', q: 'Raise the monthly spend limit to $200?', at: hoursAgo(21) }))
  ids.open.push(add({ slug: 'operation-kit-dev', state: 'open', q: 'Delete the old backup folders on the server?', at: hoursAgo(20) }))
  // Withdrawn after it sat in Needs you (the card finished): a person may have seen it.
  ids.seen = add({ slug: 'operation-kit-dev', state: 'withdrawn', q: 'Which onboarding prompt should the new bot use?', reason: 'no longer needed (card finished)', at: hoursAgo(21) })
  const flood = db.transaction(() => {
    for (let i = 0; i < FLOOD; i++) {
      ids.flood.push(add({
        source: 'job_disposition', state: 'withdrawn', flags: JSON.stringify(['auto_default', 'policy:remembered']), q: FLOOD_Q, reason: FLOOD_REASON,
        at: minutesAgo(19 * 60 - i),
      }))
    }
  })
  flood()
}

beforeAll(() => {
  initDb()
  seed()
})
afterAll(() => {
  try { fs.unlinkSync(TMP_DB) } catch { /* ignore */ }
})

describe('a flood of decisions withdrawn without being asked (obj 904210)', () => {
  it('lists every answered and open decision in full, in both windows', () => {
    const md = dd.buildDecisionDigest(getDb(), NOW)
    const want = [...ids.answered, ...ids.open, ids.seen].sort((a, b) => b - a)
    for (const win of [dayOf(md), monthOf(md)]) {
      expect(fullRowIds(win)).toEqual(want)
      const rows = everyDecision(win)
      expect(rows).toContain('Should PR 1205 be merged?')
      expect(rows).toContain('Merge it, the branch is fine')
      expect(rows).toContain('owner (own login): admin')
      expect(rows).toContain('relayed key: admin via key Dev relay')
      expect(rows).toContain('B ≠rec')
      expect(rows).toContain('Raise the monthly spend limit to $200?')
      expect(rows).toContain('Delete the old backup folders on the server?')
      expect(rows).toContain('(open)')
      // a withdrawn decision a person may have seen keeps its full row
      expect(rows).toContain('Which onboarding prompt should the new bot use?')
      expect(rows).toContain('withdrawn: no longer needed (card finished)')
    }
    expect(md).not.toContain('Size guard')
  })

  it('shows the 1,000 withdrawn ones as one grouped row with the count, ids and times', () => {
    const md = dd.buildDecisionDigest(getDb(), NOW)
    for (const win of [dayOf(md), monthOf(md)]) {
      const groups = groupedRows(win)
      expect(groups).toHaveLength(1)
      const g = groups[0]
      expect(g.startsWith(`| ${FLOOD} x | operationkit | deploy | job_disposition | Deploy these 1 commit(s)`)).toBe(true)
      expect(g).toContain('withdrawn: Not asked: a saved answer for this workspace covers it (#32)')
      expect(g).toContain(`| ${ids.flood[0]}-${ids.flood[FLOOD - 1]} |`)
      expect(g).toContain(`| ${minutesAgo(19 * 60)} | ${minutesAgo(19 * 60 - (FLOOD - 1))} |`)
      // the repeated question is printed once, not 1,000 times
      expect(win.split('Deploy these 1 commit(s)').length - 1).toBe(1)
      expect(win).toContain(`${FLOOD} decision(s) in 1 group(s)`)
    }
  })

  it('leaves the Counts tables as they were: every withdrawn decision is still counted', () => {
    const md = dd.buildDecisionDigest(getDb(), NOW)
    const total = FLOOD + 6
    for (const win of [dayOf(md), monthOf(md)]) {
      expect(win).toContain(`**${total}** decision(s) raised or answered; **3** answered (2 by the owner's own login, 1 through a relayed key, 0 by another person, 0 by the system); 2 still open, ${FLOOD + 1} withdrawn.`)
      const c = counts(win)
      expect(c.split(COUNTS_HEADER).length - 1).toBe(4)
      for (const h of ['#### By category', '#### By raising bot or agent', '#### By workspace', "#### Answered by the owner's own login only, by category"]) expect(c).toContain(h)
      // deploy: the relayed answer + the whole flood
      expect(c).toContain(`| deploy | 1 | 1 | 0 | 0 | 0 | 0 | ${FLOOD} |`)
      expect(c).toContain('| merge_pr | 1 | 1 | 0 | 0 | 1 | 0 | 0 |')
      expect(c).toContain('| outbound_message | 1 | 0 | 1 | 0 | 0 | 0 | 0 |')
      expect(c).toContain(`| operationkit | 3 | 2 | 1 | 0 | 1 | 2 | ${FLOOD + 1} |`)
      expect(c).toContain(`| (person / worker) (operationkit) | 0 | 0 | 0 | 0 | 0 | 0 | ${FLOOD} |`)
      expect(c).toContain('| operation-kit-dev (operationkit) | 3 | 2 | 1 | 0 | 1 | 2 | 1 |')
    }
    // the same numbers the count function gives over every decision in the window
    const owners = dd.ownerSet(getDb())
    const w = dd.collectWindow(getDb(), 'x', new Date(NOW.getTime() - 24 * 3600_000), owners)
    expect(w.decisions).toHaveLength(total)
    expect(dd.countBy(w.decisions, d => d.workspace)).toEqual([
      { key: 'operationkit', answered: 3, took: 2, other: 1, own: 0, notes: 1, open: 2, withdrawn: FLOOD + 1 },
    ])
  })

  it('stays under the size guard, and far under what one row per decision would take', () => {
    const md = dd.buildDecisionDigest(getDb(), NOW)
    expect(dd.DIGEST_MAX_CHARS).toBe(60_000)
    expect(md.length).toBeLessThan(dd.DIGEST_MAX_CHARS)
    expect(md.length).toBeLessThan(12_000)
  })

  it('tells asked from never asked', () => {
    expect(dd.isAutoWithdrawn({ state: 'withdrawn', flags: '["auto_default","policy:remembered"]', withdrawn_reason: 'x' })).toBe(true)
    expect(dd.isAutoWithdrawn({ state: 'withdrawn', flags: null, withdrawn_reason: 'Not asked: it is not a call only a person can make.' })).toBe(true)
    expect(dd.isAutoWithdrawn({ state: 'withdrawn', flags: null, withdrawn_reason: 'superseded by decision #12' })).toBe(true)
    expect(dd.isAutoWithdrawn({ state: 'withdrawn', flags: null, withdrawn_reason: 'no longer needed (card finished)' })).toBe(false)
    // a person asked a question on it before it was withdrawn: they saw it
    expect(dd.isAutoWithdrawn({ state: 'withdrawn', flags: null, withdrawn_reason: 'superseded by decision #12' }, 1)).toBe(false)
    expect(dd.isAutoWithdrawn({ state: 'decided', flags: '["auto_default"]', withdrawn_reason: null })).toBe(false)
    expect(dd.isAutoWithdrawn({ state: 'open', flags: null, withdrawn_reason: null })).toBe(false)
  })
})

describe('the size guard shortens the oldest full rows (obj 904210)', () => {
  const ANSWERED = 400
  const decided: number[] = []
  const open: number[] = []

  beforeAll(() => {
    const db = getDb()
    const card = Number(db.prepare("INSERT INTO objectives (title, workspace, status) VALUES ('Many answers', 'operationkit', 'done')").run().lastInsertRowid)
    const opts = JSON.stringify([{ key: 'A', label: 'Yes' }, { key: 'B', label: 'No' }])
    const ins = db.prepare(
      `INSERT INTO decisions (objective_id, workspace, agent_slug, source, state, question, options, recommended, chosen, decided_by, decided_at, decision_note, outcome, created_at, updated_at)
       VALUES (?, 'operationkit', 'operation-kit-dev', 'bot', ?, ?, ?, 'A', ?, ?, ?, ?, ?, ?, ?)`,
    )
    db.transaction(() => {
      // 400 answered decisions spread over days 2..22 ago, each a different question with a long note
      for (let i = 0; i < ANSWERED; i++) {
        const at = hoursAgo(48 + (ANSWERED - i))
        decided.push(Number(ins.run(card, 'decided', `Should item ${i} of the long cleanup list be merged this week?`, opts, 'A', 'admin', at, `Answer note ${i}: ${'keep going with the plan as written. '.repeat(4)}`, 'sent', at, at).lastInsertRowid))
      }
      for (let i = 0; i < 3; i++) open.push(Number(ins.run(card, 'open', `Open ask ${i}: wait until next week?`, opts, null, null, null, null, null, hoursAgo(600), hoursAgo(600)).lastInsertRowid))
    })()
  })

  it('keeps the file under the guard, says so near the top, and never shortens an open decision', () => {
    const md = dd.buildDecisionDigest(getDb(), NOW)
    expect(md.length).toBeLessThanOrEqual(dd.DIGEST_MAX_CHARS)
    const note = md.split('\n').find(l => l.startsWith('_Size guard:'))
    expect(note).toBeTruthy()
    expect(md.indexOf('_Size guard:')).toBeLessThan(md.indexOf('## Last 24 hours'))
    expect(note).toMatch(/kept under 60,000 characters\. To fit, \d+ of the oldest full decision row\(s\) are shown in the grouped form/)
    const month = monthOf(md)
    const full = fullRowIds(month)
    // every open decision, old ones included, is a full row
    for (const id of [...ids.open, ...open]) expect(full).toContain(id)
    // the newest answered rows stay full; the ones shortened are the OLDEST
    const fullDecided = decided.filter(id => full.includes(id))
    const shortened = decided.filter(id => !full.includes(id))
    expect(shortened.length).toBeGreaterThan(0)
    expect(fullDecided.length).toBeGreaterThan(0)
    expect(Math.max(...shortened)).toBeLessThan(Math.min(...fullDecided))
    // the note counts every row shortened: those, plus the three older answers and the seen-withdrawn row of this window
    for (const id of [...ids.answered, ids.seen]) expect(full).not.toContain(id)
    expect(Number(/To fit, (\d+) of/.exec(note!)![1])).toBe(shortened.length + ids.answered.length + 1)
    // shortened rows are grouped, not dropped: the group counts add up to every decision without a full row
    const groupedTotal = groupedRows(month).reduce((n, l) => n + Number(/^\| (\d+) x/.exec(l)![1]), 0)
    const unprinted = Number(/covering (\d+) decision\(s\) are not printed/.exec(everyDecision(month))?.[1] ?? 0)
    expect(groupedTotal + unprinted + full.length).toBe(FLOOD + 6 + ANSWERED + 3)
    // nothing is dropped from the counts
    expect(month).toContain(`**${FLOOD + 6 + ANSWERED + 3}** decision(s) raised or answered; **${ANSWERED + 3}** answered`)
    expect(counts(month)).toContain(`| operationkit | ${ANSWERED + 3} |`)
    // the last 24 hours still lists its answered rows in full
    expect(fullRowIds(dayOf(md))).toEqual([...ids.answered, ...ids.open, ids.seen].sort((a, b) => b - a))
  })

  it('honours a smaller limit too, and writes the guarded text to the file', () => {
    const md = dd.buildDecisionDigest(getDb(), NOW, 30_000)
    expect(md.length).toBeLessThanOrEqual(30_000)
    for (const id of open) expect(fullRowIds(monthOf(md))).toContain(id)
    const kbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-digest-flood-kb-'))
    const r = dd.writeDecisionDigest({ db: getDb(), now: NOW, kbDir })
    const written = fs.readFileSync(r.latest, 'utf8')
    expect(written.length).toBeLessThanOrEqual(dd.DIGEST_MAX_CHARS)
    expect(written).toContain('_Size guard:')
  })
})
