import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

// Fixtures only (obj 902290): a throwaway DB and two throwaway knowledge bases
// under os.tmpdir(), one named `second-brain` and one that is not. Set before
// the server modules load, so nothing here reads or writes a real install.
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-capture-gap-')))
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'test-secret-capture-gap'
process.env.SECOND_BRAIN_ROOT = path.join(TMP, 'second-brain')

const { isCaptureGap } = await import('./session-intel-pipeline.js')
const { docsApiCaptureSaves, docsApiSaveMarker } = await import('./capture-saves.js')
const { initDb, getDb } = await import('../db/index.js')
const { createWorkspace, invalidateWorkspacesCache } = await import('./workspaces.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { default: docsRouter } = await import('../routes/docs.js')

const NO_VAULT_DOC = [
  '/home/operator/ai-workspace/objective-memory/705188/NOTES.md',
  '/home/operator/projects/example3-platform/scripts/daily_sync.py',
]

describe('isCaptureGap', () => {
  it('does NOT flag a recurring job (routine_id set) even with decisions and no vault doc', () => {
    expect(isCaptureGap(2, 792, NO_VAULT_DOC)).toBe(false)
  })

  it('still flags a NON-routine session that claimed decisions and wrote no vault doc', () => {
    expect(isCaptureGap(3, null, NO_VAULT_DOC)).toBe(true)
    expect(isCaptureGap(3, undefined, NO_VAULT_DOC)).toBe(true)
  })

  it('does not flag when a vault decision doc WAS written', () => {
    expect(isCaptureGap(2, null, [
      ...NO_VAULT_DOC,
      '/home/operator/second-brain/workspaces/example/decisions/2026-08-10-capture-gap-false-positive-storm.md',
    ])).toBe(false)
  })

  it('matches vault docs under personal/ as well as workspaces/<ws>/', () => {
    expect(isCaptureGap(1, null, [
      '/home/operator/second-brain/personal/decisions/2026-08-10-some-choice.md',
    ])).toBe(false)
  })

  it('does not flag when no decisions were extracted, routine or not', () => {
    expect(isCaptureGap(0, null, NO_VAULT_DOC)).toBe(false)
    expect(isCaptureGap(0, 792, NO_VAULT_DOC)).toBe(false)
  })

  it('routine_id of 0 is still a routine (do not use a truthiness check)', () => {
    expect(isCaptureGap(2, 0, NO_VAULT_DOC)).toBe(false)
  })

  it('does not treat a non-decisions second-brain write as a capture', () => {
    expect(isCaptureGap(1, null, [
      '/home/operator/second-brain/workspaces/example/active.md',
      '/home/operator/second-brain/workspaces/example/insights/2026-08-10-note.md',
    ])).toBe(true)
  })
})

// ── obj 902290: a save made through the docs API, on any root folder name ────

/** What a sandboxed session's transcript shows: its worktree, never the vault. */
const SANDBOX_FILES = ['/workspace/decision.md', '/workspace/repo/app/server/src/routes/docs.ts']

describe('isCaptureGap: the knowledge base root is not hard-coded', () => {
  const ROOT = '/srv/team-notes'

  it('does not flag an on-disk decision doc under a root that is not named second-brain', () => {
    expect(isCaptureGap(2, null, [...NO_VAULT_DOC, `${ROOT}/workspaces/example/decisions/2026-12-05-x.md`], 'decisions', { kbRoot: ROOT })).toBe(false)
    expect(isCaptureGap(2, null, [`${ROOT}/personal/decisions/2026-12-05-x.md`], 'decisions', { kbRoot: ROOT })).toBe(false)
    expect(isCaptureGap(2, null, [`${ROOT}/workspaces/example/log/2026-12/x.md`], 'log-by-month', { kbRoot: ROOT })).toBe(false)
  })

  it('still flags under that root when nothing, or only a non-capture page, was written', () => {
    expect(isCaptureGap(2, null, NO_VAULT_DOC, 'decisions', { kbRoot: ROOT })).toBe(true)
    expect(isCaptureGap(2, null, [`${ROOT}/workspaces/example/active.md`, `${ROOT}/workspaces/example/insights/x.md`], 'decisions', { kbRoot: ROOT })).toBe(true)
    // A decisions folder somewhere that is not the knowledge base is not a capture.
    expect(isCaptureGap(2, null, ['/workspace/repo/docs/decisions/adr-1.md'], 'decisions', { kbRoot: ROOT })).toBe(true)
    // The root name is matched literally, not as a regex.
    expect(isCaptureGap(2, null, ['/srv/kbXv2/workspaces/example/decisions/x.md'], 'decisions', { kbRoot: '/srv/kb.v2' })).toBe(true)
  })

  it('a non-sandboxed session writing under second-brain behaves as before, whatever the root is', () => {
    const doc = '/home/operator/second-brain/workspaces/example/decisions/2026-08-10-x.md'
    expect(isCaptureGap(2, null, [doc], 'decisions', { kbRoot: ROOT })).toBe(false)
    expect(isCaptureGap(2, null, [doc], 'decisions', { kbRoot: '/home/operator/second-brain' })).toBe(false)
    expect(isCaptureGap(2, null, NO_VAULT_DOC, 'decisions', { kbRoot: '/home/operator/second-brain' })).toBe(true)
  })
})

describe.each(['second-brain', 'team-notes'])('capture saved through PUT /api/docs/file (knowledge base root named %s)', (rootName) => {
  const KB = path.join(TMP, rootName)
  const slug = `ws-${rootName}`
  const wsDir = path.join(KB, 'workspaces', slug)
  let server: http.Server
  let baseUrl: string
  let saverCard: number
  let silentCard: number
  let prevRoot: string | undefined

  const token = (objectiveId: number, readOnly = false) =>
    mintSessionToken({ objectiveId, workspace: slug, actingUserId: null, ...(readOnly ? { readOnly: true } : {}) })
  async function put(file: string, headers: Record<string, string>) {
    const res = await fetch(`${baseUrl}/api/docs/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ path: file, content: '# Decision\n', create_dirs: true }),
    })
    return res.status
  }
  const sessionPut = (file: string, objectiveId: number, readOnly = false) => put(file, { 'X-CC-Session-Token': token(objectiveId, readOnly) })
  /** The check exactly as processExtraction makes it for one session of one card. */
  const flagged = (objectiveId: number, startedAt: string, endedAt: string) =>
    isCaptureGap(2, null, SANDBOX_FILES, 'decisions', { kbRoot: KB, docsApiSaves: docsApiCaptureSaves(getDb(), objectiveId, startedAt, endedAt) })
  const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString()
  const rowsFor = (objectiveId: number) =>
    getDb().prepare('SELECT file_path, operation FROM session_file_ops WHERE session_id = ?').all(docsApiSaveMarker(objectiveId)) as { file_path: string; operation: string }[]

  beforeAll(async () => {
    prevRoot = process.env.SECOND_BRAIN_ROOT
    process.env.SECOND_BRAIN_ROOT = KB
    fs.mkdirSync(wsDir, { recursive: true })
    initDb()
    const db = getDb()
    createWorkspace({ slug, name: slug })
    invalidateWorkspacesCache()
    const card = (title: string) =>
      Number(db.prepare(`INSERT INTO objectives (title, workspace, agent_context) VALUES (?, ?, 'general')`).run(title, slug).lastInsertRowid)
    saverCard = card('saves its decision')
    silentCard = card('saves nothing')
    db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (1, 'admin', 'x', 'admin')`).run()
    const app = express()
    app.use(express.json())
    app.use(cookieParser())
    app.use('/api/docs', docsRouter)
    await new Promise<void>(r => { server = app.listen(0, '127.0.0.1', () => r()) })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('no address')
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>(r => server.close(() => r()))
    process.env.SECOND_BRAIN_ROOT = prevRoot
  })

  it('a sandboxed session that saves its decision doc through the docs PUT route is NOT flagged', async () => {
    const startedAt = iso(-1000)
    const doc = path.join(wsDir, 'decisions', '2026-12-05-capture-alarm.md')
    expect(flagged(saverCard, startedAt, iso())).toBe(true) // before the save
    expect(await sessionPut(doc, saverCard)).toBe(200)
    expect(fs.existsSync(doc)).toBe(true)
    expect(rowsFor(saverCard)).toEqual([{ file_path: doc, operation: 'create' }])
    expect(flagged(saverCard, startedAt, iso())).toBe(false)
  })

  it('a session that saves nothing IS still flagged', async () => {
    const startedAt = iso(-1000)
    // Another card saving its doc does not cover this one.
    expect(flagged(silentCard, startedAt, iso())).toBe(true)
    // A page outside the capture folder is not a capture.
    expect(await sessionPut(path.join(wsDir, 'notes', 'scratch.md'), silentCard)).toBe(200)
    // A folder merely named like the capture folder, outside the knowledge folder, cannot be written at all.
    expect(await sessionPut(path.join(TMP, 'elsewhere', 'decisions', 'x.md'), silentCard)).toBe(403)
    // A reviewer's read-only token cannot save, so it cannot clear the alarm either.
    expect(await sessionPut(path.join(wsDir, 'decisions', 'reviewer.md'), silentCard, true)).toBe(403)
    expect(rowsFor(silentCard)).toEqual([])
    expect(flagged(silentCard, startedAt, iso())).toBe(true)
  })

  it('a save counts only for the session it was made in, not for a later or earlier one on the same card', async () => {
    await new Promise(r => setTimeout(r, 15))
    // A follow-up session on the saver card that saves nothing new.
    expect(flagged(saverCard, iso(), iso(60_000))).toBe(true)
    // A session that ended before the save.
    expect(flagged(saverCard, iso(-3_600_000), iso(-1_800_000))).toBe(true)
    // No usable start time: nothing is counted.
    expect(docsApiCaptureSaves(getDb(), saverCard, undefined, iso())).toEqual([])
  })

  it('a save by a signed-in person is not recorded as a card session save', async () => {
    const cookie = `token=${jwt.sign({ id: 1, username: 'admin', role: 'admin' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })}`
    const before = getDb().prepare('SELECT COUNT(*) AS n FROM session_file_ops').get() as { n: number }
    expect(await put(path.join(wsDir, 'decisions', 'by-a-person.md'), { Cookie: cookie })).toBe(200)
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM session_file_ops').get()).toEqual(before)
  })
})

afterAll(() => {
  try { getDb().close() } catch { /* never opened */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})
