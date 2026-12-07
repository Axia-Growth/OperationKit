/**
 * Guard: every card insert path that can set `parent_id` calls
 * `linkInheritedLoop` (obj 902217, docs/design/LOOPS.md §6 "New children join
 * automatically").
 *
 * A child card created under a card that is in a loop must join the same loop.
 * There is no trigger for that (the loops service owns the event and the
 * workspace/state rules), so each insert path calls the one helper right after
 * its INSERT. This test reads every non-test source file (comments stripped):
 *
 *   1. Any `INSERT INTO objectives (… parent_id …)` file must call
 *      `linkInheritedLoop(` at least once per such INSERT, after it.
 *   2. The files that call it are exactly CALL_SITES, with those counts. A new
 *      insert path goes on the list in the same change, so the reviewer sees it.
 *
 * An INSERT with no `parent_id` column cannot make a child, so it is exempt
 * until it gains one — then rule 1 fails here.
 *
 * Modelled on services/kb-semantic/kb-write-hook.guard.test.ts.
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'

const SRC = path.resolve(import.meta.dirname, '..', '..')

/** file → number of `linkInheritedLoop(` calls. */
const CALL_SITES: Record<string, number> = {
  'routes/internal-create.ts': 1, // POST /api/internal/objectives (bulk create, card sessions, cc-live fanout children)
  'routes/objectives-crud.ts': 1, // POST /api/objectives (people, agent keys)
  'services/bots/bot-jobs.ts': 1, // createBotJob: chat create_objective, outcome intake approve
  'services/flow-agent.ts': 1, // workflow `agent` node child card
  'services/flow-repair.ts': 1, // workflow repair card under the home card
  'services/routine-scheduler.ts': 1, // a routine fire under its owning node
}

/** The helper's home: defines it, never counted as a call site. */
const HOME = 'services/loops/cards.ts'

const INSERT_OBJECTIVES_RE = /\bINSERT\s+(?:OR\s+\w+\s+)?INTO\s+["`[]?objectives["`\]]?\s*\(([^)]*)\)/gi

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ''))
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue
    const abs = path.join(dir, e.name)
    if (e.isDirectory()) walk(abs, out)
    else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(abs)
  }
  return out
}

const rel = (abs: string) => path.relative(SRC, abs).split(path.sep).join('/')

/** Offsets of the INSERT INTO objectives statements whose column list names parent_id. */
function parentInserts(text: string): number[] {
  const out: number[] = []
  for (const m of text.matchAll(INSERT_OBJECTIVES_RE)) {
    if (/\bparent_id\b/.test(m[1])) out.push(m.index ?? 0)
  }
  return out
}

function callOffsets(text: string): number[] {
  return [...text.matchAll(/\blinkInheritedLoop\(/g)].map(m => m.index ?? 0)
}

describe('linkInheritedLoop is called on every card insert path that sets parent_id', () => {
  const files = walk(SRC).map(abs => ({ rel: rel(abs), text: stripComments(fs.readFileSync(abs, 'utf8')) }))

  it('scans a real tree, and every listed file exists', () => {
    expect(files.length).toBeGreaterThan(500)
    const missing = [HOME, ...Object.keys(CALL_SITES)].filter(r => !files.some(f => f.rel === r))
    expect(missing).toEqual([])
  })

  it('the pattern catches the shapes it is meant to catch', () => {
    expect(parentInserts('INSERT INTO objectives (title, parent_id, depth) VALUES (?, ?, ?)')).toHaveLength(1)
    expect(parentInserts('`INSERT INTO objectives\n   (title,\n    parent_id, depth)\n VALUES (?)`')).toHaveLength(1)
    expect(parentInserts('INSERT INTO objectives (title, status) VALUES (?, ?)')).toHaveLength(0)
    expect(parentInserts('INSERT INTO objectives_new (parent_id) SELECT parent_id FROM objectives')).toHaveLength(0)
    expect(parentInserts('INSERT INTO objective_assignees (objective_id, user_id) VALUES (?, ?)')).toHaveLength(0)
  })

  it('every INSERT that sets parent_id is followed by a linkInheritedLoop call in the same file', () => {
    const offenders: string[] = []
    for (const f of files) {
      if (f.rel === HOME) continue
      const inserts = parentInserts(f.text)
      if (!inserts.length) continue
      const calls = callOffsets(f.text)
      const after = inserts.filter(i => calls.some(c => c > i)).length
      if (calls.length < inserts.length || after < inserts.length) {
        offenders.push(`${f.rel}: ${inserts.length} insert(s) with parent_id, ${calls.length} linkInheritedLoop call(s)`)
      }
    }
    expect(offenders, 'call linkInheritedLoop(db, newId) right after the INSERT (services/loops/cards.ts) and add the file to CALL_SITES').toEqual([])
  })

  it('the call sites are exactly CALL_SITES, with those counts', () => {
    const found: Record<string, number> = {}
    for (const f of files) {
      if (f.rel === HOME) continue
      const n = callOffsets(f.text).length
      if (n) found[f.rel] = n
    }
    expect(found).toEqual(CALL_SITES)
  })

  it('the guard itself catches an insert path that skips the call', () => {
    const bad = 'db.prepare(`INSERT INTO objectives (title, parent_id) VALUES (?, ?)`).run(t, p)\nreturn id'
    const good = bad + '\nlinkInheritedLoop(db, id)'
    const skips = (t: string) => parentInserts(t).length > callOffsets(t).filter(c => c > parentInserts(t)[0]).length
    expect(skips(bad)).toBe(true)
    expect(skips(good)).toBe(false)
  })
})
