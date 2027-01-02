/**
 * The review panel shows each round's mode and screenshots to the person who
 * signs off, so both must come from what the reviewer did. Runs the real
 * `pollAIReviewSessions` against a real database and real reviewer transcripts.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-reviewer-evidence-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-reviewer-evidence'
process.env.TRANSCRIPT_DIR = TMP
process.env.PROJECTS_DIR = TMP

vi.mock('../ws/index.js', () => ({ broadcast: vi.fn(), broadcastToObjective: vi.fn() }))
vi.mock('./notifier.js', () => ({ sendTelegram: vi.fn(), insertAlert: vi.fn() }))
vi.mock('./session-intel-pipeline.js', () => ({ queueExtraction: vi.fn() }))
// The reviewer session is over; nothing here should reach tmux or the network.
vi.mock('./session-control.js', async (orig) => {
  const actual = await (orig() as Promise<Record<string, unknown>>)
  return { ...actual, getSessionState: () => 'dead', killTmuxByName: () => false }
})

const { getDb, initDb } = await import('../db/index.js')
const { pollAIReviewSessions } = await import('./poller-ai-review.js')
const { HOST_REVIEW_SHOTS_DIR } = await import('./jail-path-guard.js')

beforeAll(() => { initDb() })
afterAll(() => {
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
  for (const dir of shotDirs) fs.rmSync(dir, { recursive: true, force: true })
})

const RUBRIC = [{ id: 'crit-1', criterion: 'The table shows every row', type: 'visual', method: 'browser' }]

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const shotDirs: string[] = []
/** A capture the reviewer really took: a PNG in its own screenshot folder for
 *  this card (`/tmp/cc-review-shots/<id>/`, where a tmux reviewer saves them). */
function takeShot(objectiveId: number): string {
  const dir = path.join(HOST_REVIEW_SHOTS_DIR, String(objectiveId))
  fs.mkdirSync(dir, { recursive: true })
  shotDirs.push(dir)
  const shot = path.join(dir, 'table.png')
  fs.writeFileSync(shot, PNG)
  return shot
}
/** A real PNG on this server, but outside the reviewer's screenshot folder. */
const OUTSIDE_SHOT = path.join(TMP, 'shots', 'table.png')
fs.mkdirSync(path.dirname(OUTSIDE_SHOT), { recursive: true })
fs.writeFileSync(OUTSIDE_SHOT, PNG)
/** A capture the reviewer only wrote about: no such file on this server. */
const UNTAKEN_SHOT = path.join(TMP, 'shots', 'never-taken.png')

type Block = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
const browserCall = (id: string): Block => ({ type: 'tool_use', id, name: 'mcp__playwright__browser_navigate', input: { url: 'http://localhost:5173' } })
const readCall = (id: string): Block => ({ type: 'tool_use', id, name: 'Read', input: { file_path: '/workspace/src/Table.tsx' } })
const text = (t: string): Block => ({ type: 'text', text: t })

let nextId = 9400300
/** Seeds a routine task under review (a pass closes it with nobody looking). */
function seedUnderReview(blocks: Block[]): number {
  const id = nextId++
  const sid = `cc-${id}-reviewer`
  getDb().prepare(
    `INSERT INTO objectives (id, title, type, status, effort, project, workspace, ai_review_session_id, ai_review_iteration, routine_id, acceptance_criteria)
     VALUES (?, ?, 'task', 'ai_review', 'normal', 'operationkit', 'operationkit', ?, 1, 4242, ?)`,
  ).run(id, `obj ${id}`, sid, JSON.stringify(RUBRIC))
  fs.writeFileSync(path.join(TMP, `${sid}.jsonl`), [
    ...blocks.map(b => JSON.stringify({ type: 'assistant', message: { content: [b] } })),
    JSON.stringify({ type: 'result', subtype: 'success' }),
  ].join('\n') + '\n')
  return id
}

function reviewRowOf(id: number) {
  const row = getDb().prepare('SELECT mode, verdict, screenshot_paths, markdown_body FROM objective_reviews WHERE objective_id = ?').get(id) as {
    mode: string; verdict: string; screenshot_paths: string; markdown_body: string
  }
  return { ...row, screenshots: JSON.parse(row.screenshot_paths) as string[] }
}
function cardOf(id: number) {
  return getDb().prepare('SELECT status, ai_review_findings, blocked_reason FROM objectives WHERE id = ?').get(id) as {
    status: string; ai_review_findings: string | null; blocked_reason: string | null
  }
}

describe('review evidence comes from what the reviewer did', () => {
  it('a browser claim with no browser call is recorded as doc, and an untaken screenshot is not listed', async () => {
    const id = seedUnderReview([
      readCall('t1'),
      text([
        '<mode>browser</mode>',
        '<verdict>pass</verdict>',
        '<findings>',
        `- [PASS] crit-1: all 40 rows render, see ${UNTAKEN_SHOT}`,
        '</findings>',
      ].join('\n')),
    ])
    await pollAIReviewSessions()

    const row = reviewRowOf(id)
    expect(row.mode).toBe('doc')
    expect(row.screenshots).toEqual([])
    expect(row.markdown_body).toContain('Recorded as `doc`, not `browser`')
    expect(row.markdown_body).toContain(`\`${UNTAKEN_SHOT}\``)
    // The reviewer's own evidence is kept, ahead of the notes.
    expect(row.markdown_body.startsWith('- [PASS] crit-1')).toBe(true)
  })

  it('a reviewer that drove the browser keeps browser mode and its real screenshot, findings untouched', async () => {
    const REAL_SHOT = takeShot(nextId)
    const findings = `- [PASS] crit-1: all 40 rows render, see ${REAL_SHOT}`
    const id = seedUnderReview([
      browserCall('t1'),
      text(`<mode>browser</mode>\n<verdict>pass</verdict>\n<findings>\n${findings}\n</findings>`),
    ])
    await pollAIReviewSessions()

    const row = reviewRowOf(id)
    expect(row.mode).toBe('browser')
    expect(row.screenshots).toEqual([REAL_SHOT])
    expect(row.markdown_body).toBe(findings)
    expect(cardOf(id).status).toBe('done')
  })

  it('a real image outside the reviewer\'s own screenshot folder is not listed as evidence', async () => {
    // Paths come from the reviewer's own text, so only its own folder for this
    // card counts: another card's folder and any other file on the server do not.
    const otherCardShot = takeShot(nextId + 1000)
    const id = seedUnderReview([
      browserCall('t1'),
      text([
        '<mode>browser</mode>',
        '<verdict>pass</verdict>',
        '<findings>',
        `- [PASS] crit-1: all 40 rows render, see ${OUTSIDE_SHOT} and ${otherCardShot}`,
        '</findings>',
      ].join('\n')),
    ])
    await pollAIReviewSessions()

    const row = reviewRowOf(id)
    expect(row.mode).toBe('browser')
    expect(row.screenshots).toEqual([])
    expect(row.markdown_body).toContain(`\`${OUTSIDE_SHOT}\``)
    expect(row.markdown_body).toContain(`\`${otherCardShot}\``)
    expect(row.markdown_body).toContain('not listed as evidence')
  })

  it('a missing mode tag is no longer recorded as a browser review', async () => {
    const findings = '- [PASS] crit-1: Table.tsx maps every row with no slice'
    const id = seedUnderReview([readCall('t1'), text(`<verdict>pass</verdict>\n<findings>\n${findings}\n</findings>`)])
    await pollAIReviewSessions()

    const row = reviewRowOf(id)
    expect(row.mode).toBe('doc')
    expect(row.markdown_body).toBe(findings) // no claim was made, so no note
  })

  it('notes go after the findings, so a preview-infra block keeps its marker line', async () => {
    const id = seedUnderReview([
      text([
        '<mode>browser</mode>',
        '<verdict>blocked</verdict>',
        '<findings>',
        'PREVIEW-INFRA-UNREACHABLE: preview.example.test connection refused',
        `Tried to capture ${UNTAKEN_SHOT}`,
        '</findings>',
      ].join('\n')),
    ])
    await pollAIReviewSessions()

    const card = cardOf(id)
    expect(card.ai_review_findings?.startsWith('PREVIEW-INFRA-UNREACHABLE:')).toBe(true)
    expect(card.ai_review_findings).toContain('not listed as evidence')
    expect(card.blocked_reason).toBe('preview-infra')
  })
})
