/**
 * Gemini 4 Neon through the REAL spawn entry point (obj 901948): only the two
 * process edges are faked (execSync = tmux, execFileSync = docker), as in
 * session-jail-wiring.test.ts. Proves the wrapper a Neon card gets runs agy —
 * never claude — with no API key exported, in tmux and in the jail.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'

const execSyncCalls: string[] = []
const execFileSyncCalls: Array<{ file: string; argv: string[] }> = []
vi.mock('child_process', async (orig) => ({
  ...(await orig<typeof import('child_process')>()),
  execSync: (cmd: string) => { execSyncCalls.push(String(cmd)); return Buffer.from('') },
  execFileSync: (file: string, argv: string[]) => { execFileSyncCalls.push({ file, argv }); return 'abc123def456\n' },
}))
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  execFile: () => undefined,
  execSync: (cmd: string) => { execSyncCalls.push(String(cmd)); return Buffer.from('') },
  execFileSync: (file: string, argv: string[]) => { execFileSyncCalls.push({ file, argv }); return 'abc123def456\n' },
}))

let tmp: string
const saved: Record<string, string | undefined> = {}
const ENV_KEYS = ['SESSION_ISOLATION', 'CC_SCRIPT_DIR', 'CC_JAIL_HOME_ROOT', 'CC_JAIL_SEAT_LOGIN_ROOT', 'DB_PATH']

function spawnOpts(root: string, model: string) {
  return {
    sessionId: 'cc-901948-1764400000000',
    objectiveId: 901948,
    homeDir: path.join(root, 'seat-home'),
    workdir: path.join(root, 'worktree'),
    worktreeRoot: path.join(root, 'worktree'),
    prompt: 'do the Neon thing',
    jsonlPath: path.join(root, 'transcripts', 'session.jsonl'),
    logPath: path.join(root, 'transcripts', 'session.log'),
    model,
    env: { CC_ACTING_USER_ID: '1', WS_SECRET: 'fake-ws-value', GEMINI_API_KEY: 'fake-gemini-api-key-must-not-export' },
  }
}

async function loadSpawn() {
  vi.resetModules()
  const db = await import('../db/index.js')
  db.initDb()
  return (await import('./session-tmux.js')).spawnInTmux
}

beforeEach(() => {
  execSyncCalls.length = 0
  execFileSyncCalls.length = 0
  for (const k of ENV_KEYS) saved[k] = process.env[k]
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-spawn-'))
  for (const d of ['seat-home', 'worktree', 'transcripts']) fs.mkdirSync(path.join(tmp, d), { recursive: true })
  fs.writeFileSync(path.join(tmp, 'transcripts', 'session.jsonl'), '{"type":"prompt"}\n')
  fs.writeFileSync(path.join(tmp, 'transcripts', 'session.log'), 'header\n')
  process.env.CC_SCRIPT_DIR = path.join(tmp, 'cc-scripts')
  process.env.CC_JAIL_HOME_ROOT = path.join(tmp, 'jail-homes')
  process.env.CC_JAIL_SEAT_LOGIN_ROOT = path.join(tmp, 'seat-logins')
  process.env.DB_PATH = path.join(tmp, 'test.db')
  delete process.env.SESSION_ISOLATION
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('a Neon card spawns agy, never claude', () => {
  it('tmux mode: the wrapper runs agy on the seat HOME with no API key exported', async () => {
    const spawnInTmux = await loadSpawn()
    spawnInTmux(spawnOpts(tmp, 'gemini-4-neon-high'))
    const body = fs.readFileSync(path.join(tmp, 'cc-scripts', 'cc-901948-1764400000000.sh'), 'utf8')
    expect(body).toMatch(/TZ=UTC agy --output-format stream-json --dangerously-skip-permissions --disable-slash-commands/)
    expect(body).toContain('--model "gemini-4-neon-high"')
    expect(body).not.toMatch(/(^|\s)claude --print/m)
    expect(body).not.toMatch(/^\s*\S*claude\b.*--output-format/m)
    expect(body).not.toContain('--max-budget-usd')
    // GEMINI_API_KEY is unset up top and never re-exported, even though the caller env carried one.
    expect(body).toContain('unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN OPENAI_API_KEY GEMINI_API_KEY')
    expect(body).not.toContain('fake-gemini-api-key-must-not-export')
    expect(body).not.toMatch(/export GEMINI_API_KEY=/)
    expect(body).toContain("export AGY_CLI_FORCE_FILE_TOKEN_STORAGE='true'")
    expect(body).toContain("export WS_SECRET='fake-ws-value'")
    expect(execSyncCalls.some(c => c.includes('tmux new-session -d -s'))).toBe(true)
  })

  it('a Claude card in the same harness is unchanged (still claude --print)', async () => {
    const spawnInTmux = await loadSpawn()
    spawnInTmux(spawnOpts(tmp, 'claude-opus-5-5'))
    const body = fs.readFileSync(path.join(tmp, 'cc-scripts', 'cc-901948-1764400000000.sh'), 'utf8')
    expect(body).toMatch(/claude --print --output-format stream-json/)
    expect(body).not.toMatch(/(^|\s)agy\s/m)
  })

  it('jail mode: agy runs inside the jail with only the seat ~/.gemini as the extra bind', async () => {
    process.env.SESSION_ISOLATION = 'docker'
    const spawnInTmux = await loadSpawn()
    const seatGemini = path.join(tmp, 'seat-home', '.gemini')
    spawnInTmux({ ...spawnOpts(tmp, 'gemini-4-neon-high'), seatMount: { source: seatGemini, target: '/home/jailuser/.gemini' } })
    const run = execFileSyncCalls.find(c => c.argv[0] === 'run')!
    const mounts = run.argv.filter((_, i, all) => all[i - 1] === '--mount')
    expect(mounts).toHaveLength(3)
    expect(mounts[2]).toBe(`type=bind,source=${seatGemini},target=/home/jailuser/.gemini,bind-propagation=rprivate`)
    const script = fs.readFileSync(path.join(tmp, 'jail-homes', 'cc-901948-1764400000000', '.cc', 'cc-901948-1764400000000.sh'), 'utf8')
    expect(script).toMatch(/TZ=UTC agy --output-format stream-json/)
    expect(script).not.toMatch(/(^|\s)claude --print/m)
    expect(script).not.toContain('fake-gemini-api-key-must-not-export')
  })

  it('jail mode (obj 902436): the Neon seat mount binds a per-card copy of ~/.gemini, never the live seat dir', async () => {
    process.env.SESSION_ISOLATION = 'docker'
    const spawnInTmux = await loadSpawn()
    const seatGemini = path.join(tmp, 'seat-home', '.gemini')
    fs.mkdirSync(path.join(seatGemini, 'antigravity-cli'), { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(seatGemini, 'antigravity-cli', 'antigravity-oauth-token'), 'fixture-not-a-real-token', { mode: 0o600 })
    spawnInTmux({ ...spawnOpts(tmp, 'gemini-4-neon-high'), seatMount: { source: seatGemini, target: '/home/jailuser/.gemini', copyForJailUser: true } })
    const run = execFileSyncCalls.find(c => c.argv[0] === 'run')!
    const mounts = run.argv.filter((_, i, all) => all[i - 1] === '--mount')
    expect(mounts).toHaveLength(3)
    const m = /^type=bind,source=([^,]+),target=\/home\/jailuser\/\.gemini,bind-propagation=rprivate$/.exec(mounts[2])
    expect(m).not.toBeNull()
    const staged = m![1]
    expect(staged.startsWith(path.join(tmp, 'seat-logins') + path.sep)).toBe(true)
    expect(path.basename(path.dirname(staged)).startsWith('901948-')).toBe(true)
    expect(run.argv.join(' ')).not.toContain(seatGemini)
    // The copy is in place before docker run, 0600 in 0700 (owned by the jail uid when the control plane is root).
    const tokenCopy = path.join(staged, 'antigravity-cli', 'antigravity-oauth-token')
    expect(fs.readFileSync(tokenCopy, 'utf8')).toBe('fixture-not-a-real-token')
  })

  it('jail mode (obj 902436): a Neon seat with no login dir fails closed — no docker run, no signed-out agy', async () => {
    process.env.SESSION_ISOLATION = 'docker'
    const spawnInTmux = await loadSpawn()
    const missing = path.join(tmp, 'seat-home', '.gemini')
    expect(() => spawnInTmux({ ...spawnOpts(tmp, 'gemini-4-neon-high'), seatMount: { source: missing, target: '/home/jailuser/.gemini', copyForJailUser: true } }))
      .toThrow(/missing or not a directory/)
    expect(execFileSyncCalls.find(c => c.argv[0] === 'run')).toBeUndefined()
  })
})

describe('agy output in the card thread, resume and usage', () => {
  it('renders agy events and its result; captures the conversation id; counts its tokens at $0', async () => {
    vi.resetModules()
    const parser = await import('./stream-parser.js')
    const jsonl = await import('./session-jsonl.js')
    const usage = await import('./session-usage.js')
    const file = path.join(tmp, 'transcripts', 'agy.jsonl')
    const lines = [
      { type: 'prompt', text: 'brief', title: 'Neon card' },
      { event: 'message_delta', delta: 'Working ' },
      { event: 'message_delta', delta: 'on it.' },
      { event: 'tool_call', tool_name: 'run_terminal_command', tool_call_id: 't1', input: { command: 'npm test' } },
      { event: 'tool_result', tool_call_id: 't1', output: 'all green' },
      { event: 'thinking', thinking: 'hidden' },
      { event: 'result', result: { conversation_id: 'conv-abc', status: 'SUCCESS', response: 'Done: tests pass.', duration_seconds: 3.5, num_turns: 2, usage: { input_tokens: 1200, output_tokens: 300, thinking_tokens: 50, cache_read_tokens: 0, total_tokens: 1550 } } },
    ]
    fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
    const out = parser.getSessionOutput('agy-test', file)
    expect(out.find(m => m.type === 'assistant')?.text).toBe('Working on it.')
    const tool = out.find(m => m.type === 'tool')!
    expect(tool).toMatchObject({ toolName: 'run_terminal_command', toolInput: 'npm test', toolResult: 'all green' })
    expect(out.some(m => (m.text || '').includes('hidden'))).toBe(false)
    expect(out.at(-1)).toMatchObject({ type: 'result', text: 'Done: tests pass.', input_tokens: 1200 })
    expect(jsonl.extractClaudeSessionId(file)).toBe('conv-abc')
    expect(usage.sumResultEventsFromContent(fs.readFileSync(file, 'utf8'))).toEqual({ tokens: 1500, cost: 0 })
  })

  it('an errored agy run shows the Google error on the card instead of a silent end', async () => {
    vi.resetModules()
    const parser = await import('./stream-parser.js')
    const file = path.join(tmp, 'transcripts', 'agy-err.jsonl')
    fs.writeFileSync(file, JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'User location is not supported for the API use.', usage: {} } }) + '\n')
    const out = parser.getSessionOutput('agy-err', file)
    expect(out.at(-1)).toMatchObject({ type: 'error', text: 'User location is not supported for the API use.' })
  })
})

describe('Google errors park or cool the seat — they never move the card to Claude', () => {
  it('classifies quota, location and signed-out text', async () => {
    const { classifySeatFailure, resolveEngineFailover } = await import('./seat-pool.js')
    const router = await import('./account-router.js')
    expect(classifySeatFailure({ text: '429 RESOURCE_EXHAUSTED: Quota exceeded for aiplatform' })).toBe('rate_limit')
    expect(classifySeatFailure({ text: 'User location is not supported for the API use.' })).toBe('org_disabled')
    expect(classifySeatFailure({ text: "Error: authentication required. Run 'agy' to log in, then retry." })).toBe('auth')
    expect(router.isRateLimitMessage('RESOURCE_EXHAUSTED')).toBe(true)
    expect(router.authParkReason('User location is not supported for the API use.')).toBe('needs_admin')
    expect(router.isAuthFailureMessage('You are not logged into Antigravity.')).toBe(true)
    // Even with failover on and a free Claude seat, an Antigravity card queues.
    expect(resolveEngineFailover('antigravity', { enabled: true, order: ['claude', 'codex', 'grok'] }, k => k === 'claude'))
      .toEqual({ engine: 'antigravity', fellBackFrom: null, queued: true })
  })
})

describe('migration: an existing registry with the old engine CHECK', () => {
  it("widens the CHECK for 'antigravity', keeps every row and column, and files Neon once", async () => {
    const { ensureAntigravityEngine, seedAntigravityModels } = await import('../db/schema/models.js')
    const db = new Database(':memory:')
    db.exec(`
      CREATE TABLE models (
        id TEXT PRIMARY KEY, label TEXT NOT NULL,
        engine TEXT NOT NULL DEFAULT 'claude' CHECK(engine IN ('claude', 'codex', 'grok')),
        enabled INTEGER NOT NULL DEFAULT 1, is_default INTEGER NOT NULL DEFAULT 0, is_planner INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 100,
        created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        source TEXT NOT NULL DEFAULT 'seed', discovered_at TEXT, last_seen_at TEXT
      );
      CREATE UNIQUE INDEX idx_models_one_default ON models(is_default) WHERE is_default = 1;
      INSERT INTO models (id, label, engine, is_default, source, last_seen_at) VALUES ('claude-opus-5-5', 'Opus 5.5', 'claude', 1, 'seed', NULL);
      INSERT INTO models (id, label, engine, enabled, source, last_seen_at) VALUES ('grok-4.6', 'Grok 4.6', 'grok', 0, 'provider', '2026-11-01');
    `)
    expect(() => db.prepare("INSERT INTO models (id,label,engine) VALUES ('x','x','antigravity')").run()).toThrow()
    ensureAntigravityEngine(db)
    expect(seedAntigravityModels(db)).toEqual(['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh'])
    expect(seedAntigravityModels(db)).toEqual([])
    const rows = db.prepare('SELECT id, engine, enabled, is_default, source, last_seen_at FROM models ORDER BY id').all()
    expect(rows).toContainEqual({ id: 'claude-opus-5-5', engine: 'claude', enabled: 1, is_default: 1, source: 'seed', last_seen_at: null })
    expect(rows).toContainEqual({ id: 'grok-4.6', engine: 'grok', enabled: 0, is_default: 0, source: 'provider', last_seen_at: '2026-11-01' })
    expect(rows).toContainEqual({ id: 'gemini-4-neon-high', engine: 'antigravity', enabled: 1, is_default: 0, source: 'seed', last_seen_at: null })
    // The one-default index survived the rebuild.
    expect(() => db.prepare("UPDATE models SET is_default = 1 WHERE id = 'grok-4.6'").run()).toThrow()
    // An admin who switches a Neon row off is never overridden by a later boot.
    db.prepare("DELETE FROM models WHERE id = 'gemini-4-neon-low'").run()
    expect(seedAntigravityModels(db)).toEqual([])
    db.close()
  })
})
