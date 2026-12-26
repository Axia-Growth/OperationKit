// obj 902839: the loops a bot "started" as text before the chat loop learned to
// run such calls are opened once, owned by that bot, with the person's request as
// the origin. Real database; the chat rows are written the way they were stored
// before PR #1169 (raw envelope text in an assistant row).
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

process.env.JWT_SECRET = 'test-secret-recover-text-loops-xxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-recover-text-loops-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

const { initDb, getDb } = await import('../../db/index.js')
const { recoverTextFormLoopsOnce, RECOVER_TEXT_LOOPS_MARKER } = await import('./recover-text-loops.js')

const OPERATOR = 1
const WS = 'operationkit'
const DEV = 'operation-kit-dev'
const VOICE = 'Live, two-way voice chat with agents'
/** The columns these tests read back from the database. */
interface DbRow { n: number; id: number; body: string; [col: string]: unknown }
const one = (sql: string, ...p: unknown[]) => getDb().prepare(sql).get(...p) as DbRow
const msg = (role: string, content: string, slug = DEV) =>
  Number(getDb().prepare('INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (?, ?, ?, ?)').run(OPERATOR, slug, role, content).lastInsertRowid)
const setLoops = (v: '0' | '1') =>
  getDb().prepare("INSERT INTO settings (key, value) VALUES ('loops_enabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(v)
const deps = { workspaceOf: () => WS, botMayUse: (slug: string) => slug !== 'blocked-bot' }

let ask: number
beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'operator', 'x', 'admin')").run()
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Operation Kit')").run(WS)
  // A loop Dev already has (a person closed it): never brought back.
  db.prepare("INSERT INTO loops (workspace, title, goal, owner_bot, origin_kind, state) VALUES (?, 'Knowledge base link cleanup', 'Links work', ?, 'manual', 'closed')").run(WS, DEV)
  // The Dec 10 shape: the ask, then the reply that wrote start_loop as text.
  ask = msg('user', 'Research and build live, two-way voice chat with each agent. Not tied to one provider.')
  msg('assistant', `On it.\n<tool_calls>[{"name":"start_loop","arguments":{"title":"${VOICE}","goal":"A person can talk to any agent by voice, both ways, on any provider."}}]</tool_calls>`)
  msg('assistant', '<tool_calls>[{"name":"start_loop","arguments":{"title":"Knowledge base link cleanup","goal":"x"}}]</tool_calls>')
  msg('assistant', '<tool_calls>[{"name":"raise_decision","arguments":{"loop_id":21,"question":"Which?"}}]</tool_calls>')
  msg('assistant', '<tool_calls>[{"name":"start_loop","arguments":{"title":"Blocked bot work","goal":"y"}}]</tool_calls>', 'blocked-bot')
  msg('assistant', 'A normal answer about start_loop, no envelope.')
})
afterAll(() => {
  for (const p of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) if (fs.existsSync(p)) fs.unlinkSync(p)
})

describe('recoverTextFormLoopsOnce', () => {
  it('loops off: reads nothing and leaves no marker, so it runs once loops are on', () => {
    setLoops('0')
    expect(recoverTextFormLoopsOnce(getDb(), deps).ran).toBe(false)
    expect(one('SELECT 1 AS x FROM schema_migrations WHERE name = ?', RECOVER_TEXT_LOOPS_MARKER)).toBeUndefined()
    expect(one('SELECT COUNT(*) AS n FROM loops WHERE title = ?', VOICE).n).toBe(0)
  })

  it('opens the lost live-voice loop for Operation Kit Dev with the request as its origin', () => {
    setLoops('1')
    const r = recoverTextFormLoopsOnce(getDb(), deps)
    expect(r.ran).toBe(true)
    expect(r.opened).toHaveLength(1)
    const loop = one('SELECT * FROM loops WHERE title = ?', VOICE)
    expect(loop).toMatchObject({ owner_bot: DEV, workspace: WS, state: 'open', origin_kind: 'chat', origin_ref: `chat:${ask}`, requested_by_user_id: OPERATOR })
    expect(loop.origin_excerpt).toContain('two-way voice chat')
    const update = one("SELECT body FROM loop_events WHERE loop_id = ? AND kind = 'update'", loop.id)
    expect(update.body).toMatch(/never created\. Nothing has been built/)
    // Closed twin not revived; a bot that may not use the workspace gets nothing; decisions are not replayed.
    expect(r.skipped.map(s => s.why)).toEqual(expect.arrayContaining([expect.stringMatching(/already exists/), 'bot may not use the workspace']))
    expect(one("SELECT COUNT(*) AS n FROM loops WHERE title = 'Knowledge base link cleanup'").n).toBe(1)
    expect(one("SELECT COUNT(*) AS n FROM loops WHERE title = 'Blocked bot work'").n).toBe(0)
    expect(r.not_replayed).toEqual([expect.objectContaining({ tool: 'raise_decision', owner_bot: DEV })])
  })

  it('runs once: a second pass opens nothing', () => {
    expect(recoverTextFormLoopsOnce(getDb(), deps).ran).toBe(false)
    expect(one('SELECT COUNT(*) AS n FROM loops WHERE title = ?', VOICE).n).toBe(1)
  })
})
