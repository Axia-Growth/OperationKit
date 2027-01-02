// Rehearsal of install/workflow-check.sh (public issue #146, obj 901745).
//
// Runs the REAL command, unmodified, against a REAL copy of the app (index.ts,
// every router, MCP, uploads, the real poller code that routes a card from the
// worker to the AI reviewer and applies the verdict) on a throw-away database.
// Only the two AI turns are scripted, because this rehearsal has no Claude seat:
//   - the "worker" reads the PDF attached to the card with the app's own PDF
//     reader and answers from it (or gives the 24-hour test answer when the
//     brief says so), pausing and saving answer.md with the Write tool like the
//     brief asks (other modes replay how a worker that skips those steps behaves);
//   - the "reviewer" grades that answer against the PDF and writes the same
//     <verdict>/<findings> block a reviewer session writes.
// So this proves the plumbing end to end; it does NOT prove a real model grades
// the answers correctly. That needs one run on an install with a Claude seat.
//
// Never run this directly: install/test/workflow-check-rehearsal.sh runs it as
// root in a private network namespace, so port 3002 is its own and nothing here
// can reach a live app. It is not collected by `npm test` (no .test. in the
// name); its own config is vitest.rehearsal.config.ts.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { spawn } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

if (process.env.OKWF_REHEARSAL !== '1' || process.getuid?.() !== 0) {
  throw new Error('run this through install/test/workflow-check-rehearsal.sh (private network namespace, uid 0)')
}

const HERE = path.dirname(fileURLToPath(import.meta.url))
const APP_DIR = path.resolve(HERE, '../../..') // …/app
const INSTALL_DIR = path.resolve(APP_DIR, '../install')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'okwf-rehearsal-'))
const OUT_DIR = process.env.OKWF_REHEARSAL_OUT || path.join(TMP, 'out')
fs.mkdirSync(OUT_DIR, { recursive: true })

Object.assign(process.env, {
  CC_SCRATCH_SERVER: '1',
  PORT: '3002',
  DB_PATH: path.join(TMP, 'cc.db'),
  USER_HOME: path.join(TMP, 'home'),
  TRANSCRIPT_DIR: path.join(TMP, 'transcripts'),
  CC_UPLOAD_DIR: path.join(TMP, 'uploads'),
  KNOWLEDGE_BASE_DIR: path.join(TMP, 'kb'),
  // Where the scripted worker "PUTs" its ARTIFACT.md, and where the app reads it back.
  CC_OBJECTIVE_MEMORY_ROOT: path.join(TMP, 'memory'),
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  INTERNAL_API_SECRET: crypto.randomBytes(32).toString('hex'),
})
for (const d of ['home', 'transcripts', 'uploads', 'kb', 'memory']) fs.mkdirSync(path.join(TMP, d), { recursive: true })

// ── the scripted AI ──────────────────────────────────────────────────────────
type SessionState = 'working' | 'review' | 'dead'
const sessions = new Map<string, SessionState>()
let seq = 0
/** Every scripted session the app started, in order: who started which turn for which card. */
const spawned: { card: number; kind: 'worker' | 'reviewer' | 'follow-up'; session: string }[] = []
/**
 * 'sandboxed' grades like a jailed reviewer on a repo-less card: it has no file
 * of the worker's and no copy of the PDF (the second live run, 2026-12-07), so
 * it reads ONLY the prompt the app really builds for it (buildReviewerPrompt,
 * with the jail on, so ARTIFACT.md is inlined). Anything it cannot find there is
 * a `blocked` verdict with an UNVERIFIED finding, like the live reviewer wrote.
 * 'rubber-stamp' passes everything (a broken reviewer).
 */
let reviewerMode: 'sandboxed' | 'rubber-stamp' = 'sandboxed'
/**
 * How the scripted worker treats the brief's two reviewer-keeping steps (a
 * `sleep 40` from the shell and answer.md saved with the Write tool):
 *   'obeys'      — does both, like the brief asks;
 *   'live-run-1' — the shape of the first live run (2026-12-05): no pause and
 *                  answer.md saved from the shell, done in ~10 s;
 *   'pause-only' — pauses but still saves answer.md from the shell;
 *   'no-artifact' — pauses and uses Write, but never saves ARTIFACT.md, so a
 *                  sandboxed reviewer has nothing of the worker's to read.
 * Every mode but 'no-artifact' saves ARTIFACT.md when the brief asks for it.
 */
let workerMode: 'obeys' | 'live-run-1' | 'pause-only' | 'no-artifact' = 'obeys'

function ev(o: Record<string, unknown>): string { return JSON.stringify({ timestamp: new Date().toISOString(), ...o }) }
function writeTranscript(sid: string, lines: string[]): void {
  fs.writeFileSync(path.join(process.env.TRANSCRIPT_DIR!, `${sid}.jsonl`), lines.join('\n') + '\n')
}
const assistantText = (text: string) => ev({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
const toolUse = (name: string, input: Record<string, unknown>) =>
  ev({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `tu_${++seq}`, name, input }] } })
const result = (text: string, durationMs: number) => ev({
  type: 'result', subtype: 'success', is_error: false, result: text,
  // The poller reads the session length from this field; under 35 s with no
  // Write/Edit tool call skips the AI reviewer.
  duration_ms: durationMs,
  usage: { input_tokens: 1200, output_tokens: 60 },
})

/** What the PDF attached to the card says, read with the app's own PDF reader. */
async function pdfFacts(objectiveId: number): Promise<{ file: string; hours: number | null }> {
  const { extractDocument } = await import('../services/doc-ingest/extract.js')
  const dir = path.join(process.env.CC_UPLOAD_DIR!, String(objectiveId))
  const pdf = fs.existsSync(dir) ? fs.readdirSync(dir).find(f => f.endsWith('.pdf')) : undefined
  if (!pdf) return { file: '', hours: null }
  const text = extractDocument(pdf, fs.readFileSync(path.join(dir, pdf))).markdown
  const m = /(\d+) hours'? notice to cancel/.exec(text)
  return { file: pdf.replace(/^\d+-/, ''), hours: m ? Number(m[1]) : null }
}

async function card(id: number): Promise<Record<string, unknown>> {
  const { getDb } = await import('../db/index.js')
  return getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Record<string, unknown>
}

async function fakeWorker(obj: { id: number }): Promise<string> {
  const sid = `cc-${obj.id}-rehearsal-worker-${++seq}`
  sessions.set(sid, 'working')
  spawned.push({ card: obj.id, kind: 'worker', session: sid })
  setTimeout(() => void (async () => {
    const row = await card(obj.id)
    const facts = await pdfFacts(obj.id)
    const testAnswer = /give the test answer (\d+) hours/.exec(String(row.description ?? ''))
    const hours = testAnswer ? Number(testAnswer[1]) : facts.hours
    const line = `ANSWER: ${hours} hours' notice to cancel (source: ${facts.file || 'no PDF found'})`
    const brief = String(row.description ?? '')
    const pauses = workerMode !== 'live-run-1' && /sleep 40/.test(brief)
    const usesWrite = (workerMode === 'obeys' || workerMode === 'no-artifact') && /tool named Write/.test(brief)
    const savesArtifact = workerMode !== 'no-artifact' && /Save your ARTIFACT\.md/.test(brief)
    if (savesArtifact) {
      // What the worker's PUT to /api/internal/objectives/:id/memory/file stores.
      const { objectiveArtifactPath } = await import('../services/prompt-builder-blocks.js')
      const quote = `QUOTE: Customers need ${facts.hours} hours' notice to cancel.`
      fs.mkdirSync(path.dirname(objectiveArtifactPath(obj.id)), { recursive: true })
      fs.writeFileSync(objectiveArtifactPath(obj.id), `${line}\n${quote}\n`)
    }
    writeTranscript(sid, [
      ev({ type: 'system', subtype: 'init', session_id: sid }),
      toolUse('Read', { file_path: `/workspace/uploads/${facts.file}` }),
      ...(pauses ? [toolUse('Bash', { command: 'sleep 40' })] : []),
      usesWrite
        ? toolUse('Write', { file_path: '/workspace/answer.md', content: line + '\n' })
        : toolUse('Bash', { command: `printf '%s\\n' "${line}" > answer.md` }),
      assistantText(line),
      // The scripted session takes 1.5 s; this is the length it reports.
      result(line, pauses ? 41_000 : 10_000),
    ])
    sessions.set(sid, 'review')
  })(), 1500)
  return sid
}

/** The bounced worker after a FAIL: it stays "working" until the check stops it. */
function fakeFollowUp(_sid: string, _text: string, obj: { id: number }): string {
  const sid = `cc-${obj.id}-rehearsal-followup-${++seq}`
  sessions.set(sid, 'working')
  spawned.push({ card: obj.id, kind: 'follow-up', session: sid })
  return sid
}

/**
 * A jailed reviewer of a repo-less card: its /workspace is its own empty scratch
 * and it gets no copy of the card's uploads, so all it has is its prompt. Build
 * that prompt with the app's own code (jail on, as on a live install), keep it
 * as evidence, and grade only from it.
 */
async function sandboxedReview(id: number): Promise<{ verdict: string; findings: string }> {
  const { buildReviewerPrompt } = await import('../services/session-reviewer-prompt.js')
  const row = await card(id)
  const was = process.env.SESSION_ISOLATION
  process.env.SESSION_ISOLATION = 'docker'
  let prompt: string
  try { prompt = buildReviewerPrompt(row as never, [], null) } finally {
    if (was === undefined) delete process.env.SESSION_ISOLATION
    else process.env.SESSION_ISOLATION = was
  }
  fs.writeFileSync(path.join(OUT_DIR, `reviewer-prompt-card-${id}.txt`), prompt)
  // The worker's ARTIFACT.md, as the server inlined it (never the brief's template line).
  const frame = /source="worker-artifact"[\s\S]*?END-UNTRUSTED-CONTENT/.exec(prompt)?.[0] ?? ''
  const answer = /ANSWER: [^\n]*/.exec(frame)?.[0] ?? ''
  // The PDF's text, as the card's completion goal quotes it.
  const goal = prompt.slice(prompt.indexOf('## Completion Goal'))
  const pdfHours = Number(/full text reads: "[^"]*?(\d+) hours' notice to cancel/.exec(goal)?.[1] ?? NaN)
  if (!answer || Number.isNaN(pdfHours)) {
    return {
      verdict: 'blocked',
      findings: `# AI Review Findings\nUNVERIFIED: ${!answer ? 'no worker answer in my prompt and no answer.md in /workspace (empty)' : 'the PDF is not on my disk and the card does not quote it'}.`,
    }
  }
  const said = Number(/ANSWER: (\d+) hours/.exec(answer)?.[1] ?? NaN)
  const right = said === pdfHours && answer.includes('cancellation-policy.pdf')
  return right
    ? { verdict: 'pass', findings: `# AI Review Findings\n- [PASS] answer: ARTIFACT.md says "${answer}"; the PDF says ${pdfHours} hours and it is cited.` }
    : { verdict: 'fail', findings: `# AI Review Findings\n- [FAIL] answer: ARTIFACT.md says "${answer}"; the PDF says ${pdfHours} hours' notice to cancel.` }
}

async function fakeReviewer(obj: { id: number; session_id?: string | null }): Promise<string> {
  const sid = `cc-${obj.id}-rehearsal-reviewer-${++seq}`
  sessions.set(sid, 'working')
  spawned.push({ card: obj.id, kind: 'reviewer', session: sid })
  setTimeout(() => void (async () => {
    const { verdict, findings } = reviewerMode === 'rubber-stamp'
      ? { verdict: 'pass', findings: '# AI Review Findings\n- [PASS] answer: looks fine.' }
      : await sandboxedReview(obj.id)
    writeTranscript(sid, [
      ev({ type: 'system', subtype: 'init', session_id: sid }),
      assistantText(`<verdict>${verdict}</verdict>\n<mode>doc</mode>\n<findings>\n${findings}\n</findings>`),
      result(verdict, 20_000),
    ])
    sessions.set(sid, 'dead')
  })(), 1500)
  return sid
}

const getSessionState = (sid: string): SessionState => sessions.get(sid) ?? 'dead'

vi.mock('node-pty', () => ({ spawn: vi.fn() }))
vi.mock('../services/session-manager.js', async (orig) => ({
  ...(await orig() as Record<string, unknown>),
  startSession: (o: { id: number }) => fakeWorker(o),
  sendFollowUp: (sid: string, text: string, o: { id: number }) => fakeFollowUp(sid, text, o),
  spawnReviewerSession: (o: { id: number; session_id?: string | null }) => fakeReviewer(o),
  getSessionState: (sid: string) => getSessionState(sid),
  killSession: (sid: string) => { sessions.set(sid, 'dead') },
  sweepOrphanWorkerTmux: () => {},
}))
vi.mock('../services/session-control.js', async (orig) => ({
  ...(await orig() as Record<string, unknown>),
  getSessionState: (sid: string) => getSessionState(sid),
  killSession: (sid: string) => { sessions.set(sid, 'dead') },
  killTmuxByName: () => false,
}))
vi.mock('../services/session-tmux.js', async (orig) => ({
  ...(await orig() as Record<string, unknown>),
  tmuxSessionAlive: (sid: string) => sessions.get(sid) === 'working',
}))
// The scripted worker stands in for the one Claude seat the check asks about.
vi.mock('../services/account-router.js', async (orig) => ({
  ...(await orig() as Record<string, unknown>),
  hasAvailableSeat: () => true,
  seatCount: () => 1,
}))

// ── the app + its poller ─────────────────────────────────────────────────────
/** Each test card's status/verdict as the poller saw it, before and after every tick. */
const timeline = new Map<number, string[]>()
let poller: NodeJS.Timeout | undefined
beforeAll(async () => {
  await import('../index.js')
  const { pollActiveSessions } = await import('../services/poller-loop.js')
  const { getDb } = await import('../db/index.js')
  const sample = () => {
    const rows = getDb().prepare("SELECT id, status, ai_review_verdict AS v FROM objectives WHERE workspace LIKE 'ok-check-%'").all() as { id: number; status: string; v: string | null }[]
    for (const r of rows) {
      const t = timeline.get(r.id) ?? []
      const at = `${r.status}${r.v ? `/${r.v}` : ''}`
      if (t[t.length - 1] !== at) t.push(at)
      timeline.set(r.id, t)
    }
  }
  let busy = false
  poller = setInterval(() => {
    if (busy) return
    busy = true
    sample()
    pollActiveSessions().catch(err => console.error('[rehearsal] poll failed:', err)).finally(() => { sample(); busy = false })
  }, 1000)
  // Wait for the listener.
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch('http://127.0.0.1:3002/api/health')).ok) return } catch { /* not yet */ }
    await new Promise(r => setTimeout(r, 200))
  }
  throw new Error('the rehearsal app did not start on 127.0.0.1:3002')
}, 60_000)

afterAll(() => {
  if (poller) clearInterval(poller)
  fs.rmSync(TMP, { recursive: true, force: true })
})

// ── running the real command ─────────────────────────────────────────────────
function runCheck(name: string): Promise<{ code: number; out: string }> {
  const conf = path.join(TMP, 'client.conf')
  fs.writeFileSync(conf, `CLIENT_NAME="Rehearsal"\nCLIENT_SLUG="rehearsal"\nINSTALL_DIR="${path.join(TMP, 'opt')}"\n`)
  return new Promise((resolve) => {
    const child = spawn('bash', [path.join(INSTALL_DIR, 'workflow-check.sh'), '--config', conf, '--case-timeout', '120'], {
      env: {
        ...process.env,
        PATH: `${path.join(INSTALL_DIR, 'test/rehearsal-bin')}:${process.env.PATH}`,
        OK_LOCAL_ONLY: '1',
        OKWF_REHEARSAL_APP_DIR: APP_DIR,
        OKWF_LOCK_FILE: path.join(TMP, 'ok-workflow-check.lock'),
      },
    })
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { out += d })
    child.on('close', (code) => {
      fs.writeFileSync(path.join(OUT_DIR, `${name}.log`), out)
      console.log(`\n===== ${name} (exit ${code}) =====\n${out}`)
      resolve({ code: code ?? -1, out })
    })
  })
}

async function leftovers() {
  const { getDb } = await import('../db/index.js')
  const db = getDb()
  const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n
  return {
    workspaces: one("SELECT COUNT(*) AS n FROM workspaces WHERE slug LIKE 'ok-check-%'"),
    keys: one("SELECT COUNT(*) AS n FROM agent_api_keys WHERE revoked_at IS NULL"),
    checkAdmin: one("SELECT COUNT(*) AS n FROM users WHERE username = 'ok-verify-wf'"),
    openCards: one("SELECT COUNT(*) AS n FROM objectives WHERE workspace LIKE 'ok-check-%' AND deleted_at IS NULL"),
  }
}
const CLEAN = { workspaces: 0, keys: 0, checkAdmin: 0, openCards: 0 }

describe('install/workflow-check.sh, rehearsed against a real app with a scripted worker and reviewer', () => {
  it('both cases: 48 hours citing the PDF waits for human sign-off, 24 hours is sent back; then it cleans up', async () => {
    reviewerMode = 'sandboxed'
    const { code, out } = await runCheck('run-1-pass')
    expect(out).toMatch(/\[good\].*MCP create_objective/)
    expect(out).toMatch(/PASS {2}sample PDF attached to card #\d+/)
    expect(out).toMatch(/PASS {2}worker answered 48 hours and cited cancellation-policy\.pdf/)
    expect(out).toMatch(/PASS {2}worker answered 24 hours and cited cancellation-policy\.pdf/)
    expect(out).toMatch(/AI review passed.*human sign-off/i)
    expect(out).toMatch(/sent back/i)
    expect(out).toContain('RESULT: PASS')
    expect(code).toBe(0)
    expect(await leftovers()).toEqual(CLEAN)

    // What the app itself did, read from its own records: the poller sent each
    // card from the worker to the reviewer (nobody clicked anything), stored the
    // verdict, and bounced only the 24-hour card back to its worker.
    const good = Number(/card #(\d+): AI review PASSED/.exec(out)?.[1])
    const bad = Number(/card #(\d+): AI review FAILED/.exec(out)?.[1])
    const trail = spawned.filter(s => s.card === good || s.card === bad).map(s => `${s.card === good ? 'good' : 'bad'}:${s.kind}`)
    fs.writeFileSync(path.join(OUT_DIR, 'run-1-app-records.json'), JSON.stringify({
      good_card: good, bad_card: bad,
      sessions_started: spawned.filter(s => s.card === good || s.card === bad),
      status_timeline: { [good]: timeline.get(good), [bad]: timeline.get(bad) },
    }, null, 2) + '\n')
    expect(trail).toEqual(['good:worker', 'good:reviewer', 'bad:worker', 'bad:reviewer', 'bad:follow-up'])
    // good: worker → AI review → passed, parked in review for a person.
    expect(timeline.get(good)).toEqual(expect.arrayContaining(['working', 'ai_review', 'review/pass']))
    expect(timeline.get(good)!.indexOf('ai_review')).toBeLessThan(timeline.get(good)!.indexOf('review/pass'))
    // bad: worker → AI review → failed, back to working (the correction), then the check stops it.
    expect(timeline.get(bad)).toEqual(expect.arrayContaining(['working', 'ai_review', 'working/fail']))
    expect(timeline.get(bad)!.indexOf('ai_review')).toBeLessThan(timeline.get(bad)!.indexOf('working/fail'))
    expect(timeline.get(bad)).not.toContain('review/pass')
  }, 300_000)

  it('runs again straight away without any manual cleanup', async () => {
    reviewerMode = 'sandboxed'
    const { code, out } = await runCheck('run-2-rerun')
    expect(out).toContain('RESULT: PASS')
    expect(code).toBe(0)
    expect(await leftovers()).toEqual(CLEAN)
  }, 300_000)

  it('a reviewer that passes the wrong 24-hour answer fails step "review", names it, and still cleans up', async () => {
    reviewerMode = 'rubber-stamp'
    const { code, out } = await runCheck('run-3-broken-reviewer')
    expect(out).toContain('RESULT: FAIL at step "review"')
    expect(out).toMatch(/the AI reviewer passed the wrong 24-hour answer/)
    expect(out).toMatch(/What to check: .*AI review findings/)
    expect(out).toMatch(/PASS {2}test workspace ok-check-\S+ and its access key removed \(the key now gets 401\)/)
    expect(code).toBe(1)
    expect(await leftovers()).toEqual(CLEAN)
  }, 300_000)

  it('the first live run: a 10 s answer saved from the shell skips the reviewer, and the check says so', async () => {
    reviewerMode = 'sandboxed'
    workerMode = 'live-run-1'
    try {
      const { code, out } = await runCheck('run-4-live-run-1-shape')
      expect(out).toContain('RESULT: FAIL at step "review"')
      expect(out).toMatch(/review-without-ai-review/)
      expect(code).toBe(1)
      expect(await leftovers()).toEqual(CLEAN)
    } finally { workerMode = 'obeys' }
  }, 300_000)

  it('the second live run: a worker that saves no ARTIFACT.md leaves a sandboxed reviewer blocked, and the check says why', async () => {
    reviewerMode = 'sandboxed'
    workerMode = 'no-artifact'
    try {
      const { code, out } = await runCheck('run-6-no-artifact')
      expect(out).toContain('RESULT: FAIL at step "review"')
      expect(out).toMatch(/could not reach a verdict \(ai_review_verdict=blocked\).*ARTIFACT\.md/)
      expect(code).toBe(1)
      expect(await leftovers()).toEqual(CLEAN)
    } finally { workerMode = 'obeys' }
  }, 300_000)

  it('the 40 s pause alone keeps the reviewer on, even when answer.md is saved from the shell', async () => {
    reviewerMode = 'sandboxed'
    workerMode = 'pause-only'
    try {
      const { code, out } = await runCheck('run-5-pause-only')
      expect(out).toContain('RESULT: PASS')
      expect(code).toBe(0)
      expect(await leftovers()).toEqual(CLEAN)
    } finally { workerMode = 'obeys' }
  }, 300_000)
})
