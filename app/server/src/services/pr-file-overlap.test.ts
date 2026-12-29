/**
 * obj 904957 (governance lesson 2, part A) — a card is told before it starts
 * which open pull requests change the same files.
 */
import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Objective } from '@operationkit/shared'
import { classifyPersonAsk } from '@operationkit/shared'

import {
  OVERLAP_CACHE_TTL_MS,
  OVERLAP_FAILURE_TTL_MS,
  checkFileOverlapBeforeStart,
  computeOverlap,
  fileOverlapCardLine,
  fileOverlapPromptLines,
  filesNamedInBrief,
  readOpenPrFiles,
  recordFileOverlapOnCard,
  resetFileOverlapStateForTests,
} from './pr-file-overlap.js'

const REPO = 'acme/app'
let db: Database.Database

function card(over: Partial<Objective> = {}): Objective {
  return {
    id: 500,
    title: 'Card page header: add a breadcrumb',
    description: 'Change `app/client/src/components/CardHeader.tsx` and one line in CLAUDE.md.',
    project: 'app',
    create_pr: 1,
    branch_name: 'cc/obj-500-card-header',
    ...over,
  } as unknown as Objective
}

const prList = (rows: Array<{ number: number; title?: string; headRefName: string; files: string[] }>) =>
  JSON.stringify(rows.map(r => ({ number: r.number, title: r.title ?? `PR ${r.number}`, headRefName: r.headRefName, files: r.files.map(path => ({ path })) })))

const OTHER = { number: 1275, title: 'Board cards: readable text (obj 904934)', headRefName: 'cc/obj-904934-board-card-readability', files: ['app/client/src/components/CardHeader.tsx', 'CLAUDE.md', 'app/client/src/Board.tsx'] }
const UNRELATED = { number: 1272, headRefName: 'design/calmer-automations-904937', files: ['app/client/src/Automations.tsx'] }

beforeEach(() => {
  resetFileOverlapStateForTests()
  db = new Database(':memory:')
  db.exec('CREATE TABLE objectives (id INTEGER PRIMARY KEY, branch_name TEXT)')
  db.exec("CREATE TABLE session_events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, objective_id INTEGER, event_type TEXT, description TEXT, metadata TEXT, created_at TEXT)")
  db.prepare('INSERT INTO objectives (id, branch_name) VALUES (?, ?)').run(904934, OTHER.headRefName)
})

describe('overlap with an open PR is reported before the session starts', () => {
  it('names the PR, its card and the shared files on the card and in the worker prompt', async () => {
    const exec = vi.fn(async () => prList([OTHER, UNRELATED]))
    const result = await checkFileOverlapBeforeStart(db, card(), REPO, { exec })
    expect(result).toMatchObject({ status: 'overlap', entries: [{ pr: 1275, card: 904934, files: ['app/client/src/components/CardHeader.tsx', 'CLAUDE.md'] }] })

    recordFileOverlapOnCard(db, card(), 'cc-500-1', result)
    const ev = db.prepare('SELECT event_type, description, metadata FROM session_events WHERE objective_id = 500').all() as Array<{ event_type: string; description: string; metadata: string }>
    expect(ev).toHaveLength(1)
    expect(ev[0].event_type).toBe('warning')
    expect(ev[0].description).toContain('PR 1275 (card #904934)')
    expect(ev[0].description).toContain('`CLAUDE.md`')
    expect(JSON.parse(ev[0].metadata)).toMatchObject({ kind: 'file_overlap', status: 'overlap' })

    const block = fileOverlapPromptLines(500).join('\n')
    expect(block).toContain('## File overlap with open pull requests')
    expect(block).toContain('PR 1275 (card #904934)')
    expect(block).toContain('`app/client/src/components/CardHeader.tsx`')
    expect(block).toMatch(/build around the shared files/)
    expect(block).toMatch(/STOP and report `FILE-OVERLAP:/)
    expect(block).not.toContain('PR 1272')
  })

  it('on a restart or continuation, compares the files its own branch already changes', async () => {
    const own = { number: 1300, headRefName: 'cc/obj-500-card-header', files: ['app/server/src/routes/cards.ts'] }
    const clash = { number: 1301, headRefName: 'feat/cards-api-777', title: 'Cards API (obj 777)', files: ['app/server/src/routes/cards.ts'] }
    const result = await checkFileOverlapBeforeStart(db, card({ description: 'No files named.' }), REPO, { exec: async () => prList([own, clash]) })
    expect(result).toMatchObject({ status: 'overlap', entries: [{ pr: 1301, card: 777, files: ['app/server/src/routes/cards.ts'] }] })
  })

  it('never lists the card\'s own PR as an overlap', () => {
    const own = { number: 1300, title: '', headRefName: 'cc/obj-500-card-header', files: ['CLAUDE.md'] }
    expect(computeOverlap({ prs: [own], ownBranch: 'cc/obj-500-card-header', briefFiles: ['CLAUDE.md'], cardOf: () => 500, ownCardId: 500 })).toEqual([])
  })

  it('is advisory: if its text ever reaches an ask it reads as bots handling, never a Needs you decision', () => {
    const line = fileOverlapCardLine({ status: 'overlap', repo: REPO, entries: [{ pr: 1275, title: 't', card: 904934, files: ['CLAUDE.md'] }] })!
    expect(classifyPersonAsk({ raw_note: line })).toMatchObject({ person: false, kind: 'file_overlap_warning' })
    const failed = fileOverlapCardLine({ status: 'failed', repo: REPO, reason: 'HTTP 403' })!
    expect(classifyPersonAsk({ raw_note: failed })).toMatchObject({ person: false, kind: 'file_overlap_warning' })
  })
})

describe('no overlap adds nothing', () => {
  it('no card line and no prompt lines, so the prompt is byte-identical', async () => {
    const result = await checkFileOverlapBeforeStart(db, card(), REPO, { exec: async () => prList([UNRELATED]) })
    expect(result).toEqual({ status: 'none', repo: REPO })
    expect(fileOverlapCardLine(result)).toBeNull()
    recordFileOverlapOnCard(db, card(), 'cc-500-1', result)
    expect((db.prepare('SELECT COUNT(*) AS n FROM session_events').get() as { n: number }).n).toBe(0)
    expect(fileOverlapPromptLines(500)).toEqual([])
    // What buildPrompt does with it: spreading [] changes no byte.
    const before = ['a', 'b'].join('\n')
    expect(['a', ...fileOverlapPromptLines(500), 'b'].join('\n')).toBe(before)
  })

  it('a later start with no overlap clears the block of an earlier start', async () => {
    await checkFileOverlapBeforeStart(db, card(), REPO, { exec: async () => prList([OTHER]) })
    expect(fileOverlapPromptLines(500).length).toBeGreaterThan(0)
    await checkFileOverlapBeforeStart(db, card(), REPO, { exec: async () => prList([UNRELATED]), now: () => Date.now() + OVERLAP_CACHE_TTL_MS + 1 })
    expect(fileOverlapPromptLines(500)).toEqual([])
  })

  it('a card with no PR branch or no GitHub repo is skipped without any read', async () => {
    const exec = vi.fn(async () => prList([OTHER]))
    expect(await checkFileOverlapBeforeStart(db, card({ create_pr: 0, branch_name: null } as unknown as Partial<Objective>), REPO, { exec })).toEqual({ status: 'skipped' })
    expect(await checkFileOverlapBeforeStart(db, card(), null, { exec })).toEqual({ status: 'skipped' })
    expect(exec).not.toHaveBeenCalled()
  })
})

describe('a failed PR read does not block the start', () => {
  it('resolves (never throws), says the check did not run, and adds nothing to the prompt', async () => {
    const result = await checkFileOverlapBeforeStart(db, card(), REPO, { exec: async () => { throw new Error('HTTP 403: API rate limit exceeded') } })
    expect(result).toMatchObject({ status: 'failed', repo: REPO })
    recordFileOverlapOnCard(db, card(), 'cc-500-1', result)
    const ev = db.prepare('SELECT event_type, description FROM session_events').get() as { event_type: string; description: string }
    expect(ev.event_type).toBe('warning')
    expect(ev.description).toMatch(/File overlap check did not run/)
    expect(ev.description).toMatch(/The card started anyway/)
    expect(fileOverlapPromptLines(500)).toEqual([])
  })

  it('unreadable output counts as a failed read, not a crash', async () => {
    expect(await checkFileOverlapBeforeStart(db, card(), REPO, { exec: async () => 'not json' })).toMatchObject({ status: 'failed' })
  })
})

describe('the read is cached and bounded', () => {
  it('one gh call per repo per 10 minutes, however many cards start', async () => {
    const exec = vi.fn(async () => prList([OTHER]))
    let t = 1_000_000
    const now = () => t
    await Promise.all([1, 2, 3].map(() => readOpenPrFiles(REPO, exec, now)))
    for (let i = 0; i < 20; i++) await checkFileOverlapBeforeStart(db, card({ id: 600 + i } as Partial<Objective>), REPO, { exec, now })
    expect(exec).toHaveBeenCalledTimes(1)
    expect(exec.mock.calls[0]).toEqual(['gh', ['pr', 'list', '--repo', REPO, '--state', 'open', '--limit', '30', '--json', 'number,title,headRefName,files']])
    t += OVERLAP_CACHE_TTL_MS + 1
    await readOpenPrFiles(REPO, exec, now)
    expect(exec).toHaveBeenCalledTimes(2)
  })

  it('a failed read is remembered for 2 minutes, so starts do not hammer a rate-limited API', async () => {
    const exec = vi.fn(async (): Promise<string> => { throw new Error('rate limited') })
    let t = 5_000_000
    const now = () => t
    for (let i = 0; i < 10; i++) expect((await checkFileOverlapBeforeStart(db, card(), REPO, { exec, now })).status).toBe('failed')
    expect(exec).toHaveBeenCalledTimes(1)
    t += OVERLAP_FAILURE_TTL_MS + 1
    await checkFileOverlapBeforeStart(db, card(), REPO, { exec, now })
    expect(exec).toHaveBeenCalledTimes(2)
  })
})

describe('filesNamedInBrief', () => {
  it('reads paths and bare file names, not prose or URLs', () => {
    const files = filesNamedInBrief({ title: 'Extend branch-lease.ts', description: 'See `services/loops/related.ts`, CLAUDE.md and https://example.com/research/page. No changes to .github/workflows.' } as Objective)
    expect(files).toEqual(expect.arrayContaining(['branch-lease.ts', 'services/loops/related.ts', 'CLAUDE.md']))
    expect(files.some(f => f.includes('example.com'))).toBe(false)
  })
})
