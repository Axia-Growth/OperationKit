/**
 * obj 901973 — a reviewer `pass` it could not back up is recorded as `blocked`
 * and the card waits in review. Runs the real `pollAIReviewSessions` against a
 * real database and real reviewer transcripts (same harness as
 * reviewer-pass-contradiction.integration.test.ts).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-reviewer-unverifiable-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-unverifiable'
process.env.TRANSCRIPT_DIR = TMP
process.env.PROJECTS_DIR = TMP
process.env.CC_OBJECTIVE_MEMORY_ROOT = path.join(TMP, 'objective-memory')

vi.mock('../ws/index.js', () => ({ broadcast: vi.fn(), broadcastToObjective: vi.fn() }))
vi.mock('./notifier.js', () => ({ sendTelegram: vi.fn(), insertAlert: vi.fn() }))
vi.mock('./session-intel-pipeline.js', () => ({ queueExtraction: vi.fn() }))
vi.mock('./session-control.js', async (orig) => {
  const actual = await (orig() as Promise<Record<string, unknown>>)
  return { ...actual, getSessionState: () => 'dead', killTmuxByName: () => false }
})

const { getDb, initDb } = await import('../db/index.js')
const { pollAIReviewSessions } = await import('./poller-ai-review.js')

beforeAll(() => { initDb() })
afterAll(() => {
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

const RUBRIC = [{ id: 'crit-1', criterion: 'Export includes the totals row', type: 'functional', method: 'api' }]
const PASS_TEXT = '<verdict>pass</verdict>\n<findings>\n# AI Review Findings\n\n- [PASS] crit-1: export.csv ends with the totals row\n</findings>'

type Event = Record<string, unknown>
let toolSeq = 0
/** A tool call and its result as stream-json events. */
function tool(name: string, input: Record<string, unknown>, result: string): Event[] {
  const id = `toolu_${++toolSeq}`
  return [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: result }] } },
  ]
}

let nextId = 9401100
/** Seeds a routine task under review (a pass would close it with nobody looking). */
function seed(events: Event[], opts: { description?: string; artifact?: string } = {}): number {
  const id = nextId++
  const sid = `cc-${id}-reviewer`
  getDb().prepare(
    `INSERT INTO objectives (id, title, description, type, status, effort, project, workspace, ai_review_session_id, ai_review_iteration, routine_id, acceptance_criteria)
     VALUES (?, ?, ?, 'task', 'ai_review', 'normal', 'operationkit', 'operationkit', ?, 1, 4242, ?)`,
  ).run(id, `obj ${id}`, opts.description ?? 'Build the export.', sid, JSON.stringify(RUBRIC))
  if (opts.artifact !== undefined) {
    const dir = path.join(process.env.CC_OBJECTIVE_MEMORY_ROOT!, String(id))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'ARTIFACT.md'), opts.artifact)
  }
  fs.writeFileSync(path.join(TMP, `${sid}.jsonl`), [
    ...events,
    { type: 'assistant', message: { content: [{ type: 'text', text: PASS_TEXT }] } },
    { type: 'result', subtype: 'success' },
  ].map(e => JSON.stringify(e)).join('\n') + '\n')
  return id
}

function cardOf(id: number) {
  return getDb().prepare('SELECT status, ai_review_verdict, ai_review_findings, blocked_reason FROM objectives WHERE id = ?').get(id) as {
    status: string; ai_review_verdict: string | null; ai_review_findings: string | null; blocked_reason: string | null
  }
}
function reviewVerdictOf(id: number): string {
  return (getDb().prepare('SELECT verdict FROM objective_reviews WHERE objective_id = ?').get(id) as { verdict: string }).verdict
}

function expectBlocked(id: number, kind: string) {
  const card = cardOf(id)
  expect(card.ai_review_verdict).toBe('blocked')
  // Parked for another review, never closed — even though a routine task's
  // blocked verdict would normally close it.
  expect(card.status).toBe('review')
  expect(card.blocked_reason).toBe('reviewer-unverifiable')
  expect(card.ai_review_findings).toContain('Verdict recorded as BLOCKED')
  expect(card.ai_review_findings).toContain(kind)
  // The reviewer's own evidence is kept below the note.
  expect(card.ai_review_findings).toContain('totals row')
  expect(reviewVerdictOf(id)).toBe('blocked')
}

describe('a reviewer pass that could not check the work', () => {
  it('card needs ARTIFACT.md and the worker wrote none → blocked', async () => {
    const id = seed([], { description: 'Build the export and write the results to ARTIFACT.md.' })
    await pollAIReviewSessions()
    expectBlocked(id, 'artifact_missing')
  })

  it('#901888: reviewer got "No such file or directory" and drafted the artifact itself → blocked', async () => {
    const p = '/home/operator/ai-workspace/objective-memory/901888/ARTIFACT.md'
    const id = seed([
      ...tool('Bash', { command: `cat ${p}` }, `cat: ${p}: No such file or directory`),
      ...tool('Write', { file_path: '/tmp/ARTIFACT.md', content: '# draft' }, 'File created successfully'),
    ], { artifact: '# Artifact\nExport ships the totals row.' })
    await pollAIReviewSessions()
    expectBlocked(id, 'artifact_unreadable')
    expect(cardOf(id).ai_review_findings).toContain('reviewer_wrote_artifact')
  })

  it('#709939: Playwright failed to start → blocked', async () => {
    const id = seed(tool('mcp__playwright__browser_navigate', { url: 'https://preview.test' },
      "### Error\nError: browserType.launch: Executable doesn't exist at /ms-playwright/chromium/chrome"))
    await pollAIReviewSessions()
    expectBlocked(id, 'browser_unavailable')
  })

  it('test runner missing → blocked', async () => {
    const id = seed(tool('Bash', { command: 'cd app/server && npx vitest run' }, 'sh: 1: vitest: not found'))
    await pollAIReviewSessions()
    expectBlocked(id, 'tests_unavailable')
  })

  it('a pass that really checked the work still closes the card', async () => {
    const id = seed([
      ...tool('Read', { file_path: '/m/ARTIFACT.md' }, '# Artifact\nExport ships the totals row.'),
      ...tool('Bash', { command: 'cd app/server && npx vitest run' }, ' Test Files  2 passed (2)\n Tests  9 passed (9)'),
    ], { description: 'Write the results to ARTIFACT.md.', artifact: '# Artifact\nExport ships the totals row.' })
    await pollAIReviewSessions()
    const card = cardOf(id)
    expect(card.ai_review_verdict).toBe('pass')
    expect(card.status).toBe('done')
    expect(card.blocked_reason).toBeNull()
    expect(reviewVerdictOf(id)).toBe('pass')
  })
})
