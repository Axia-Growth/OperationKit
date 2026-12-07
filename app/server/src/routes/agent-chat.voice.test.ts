/**
 * obj 901870: dictation in the bot chat. Voice is an input method, never an
 * approval. A dictated message that names a hard stop (money, credentials,
 * Cloudflare DNS / Access, a deploy) is refused and stored nowhere; a turn that
 * delivers a dictated message cannot run the hard-stop tools. Typing works.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-agent-chat-voice-xx'
const TMP_DB = path.join(os.tmpdir(), `cc-agent-chat-voice-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-chat-voice-agents-'))
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-chat-voice-kb-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.KNOWLEDGE_BASE_DIR = TMP_KB
process.env.AGENT_CHAT_PROVIDER = 'demo'

const { initDb, getDb } = await import('../db/index.js')
const { default: router } = await import('./agent-chat.js')
const { runChatTool, ToolUseError } = await import('../services/agent-chat/tools.js')
const { VOICE_REFUSED_TOOLS, voiceHardStop, voiceToolRefusal } = await import('../lib/voice-input.js')

const OWNER = 2
const WS = 'voice-ws'
let server: http.Server
let baseUrl: string
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

async function post(body: unknown) {
  const t = jwt.sign({ id: OWNER, username: 'user2', role: 'member' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
  const res = await fetch(`${baseUrl}/api/agent-chat/agents/librarian/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `token=${t}` },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

const storedUserRows = () =>
  getDb().prepare("SELECT content, meta FROM agent_chat_messages WHERE user_id = ? AND role = 'user' ORDER BY id").all(OWNER) as { content: string; meta: string | null }[]

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (2, 'user2', 'x', 'member')`).run()
  db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, 'Voice')`).run(WS)
  db.prepare('INSERT INTO user_workspaces (user_id, workspace) VALUES (?, ?)').run(OWNER, WS)
  const { seedExistingBotsOnce } = await import('../services/agent-chat/bot-workspaces.js')
  seedExistingBotsOnce(['librarian'])
  fs.mkdirSync(path.join(TMP_AGENTS, 'librarian'))
  fs.writeFileSync(path.join(TMP_AGENTS, 'librarian', 'agent.yaml'), 'name: Librarian\nsystem_prompt: You keep notes.\nknowledge_folders: [team/notes]\ntools: [search, read_file]\ncolour: blue\nversion: 1.0.0\nauthor: Test\n')
  fs.mkdirSync(path.join(TMP_KB, 'team', 'notes'), { recursive: true })
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/agent-chat', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})

describe('dictated chat messages (obj 901870)', () => {
  it('a dictated phrase is sent as a normal message and stored as voice', async () => {
    const r = await post({ text: 'What notes do we have about the office?', input: 'voice' })
    expect(r.status).toBe(200)
    const rows = storedUserRows()
    expect(rows.at(-1)?.content).toBe('What notes do we have about the office?')
    expect(JSON.parse(rows.at(-1)?.meta ?? '{}').input).toBe('voice')
  })

  it.each([
    ['money', 'Pay the vendor invoice of $400 now'],
    ['money', 'enter the bank account number for the payout'],
    ['credentials', 'go ahead and rotate the Stripe API key'],
    ['credentials', 'widen the scopes on the GitHub token'],
    ['dns_access', 'add a Cloudflare Access policy for the new domain'],
    ['deploy', 'Looks good. Deploy it.'],
  ])('refuses a dictated %s approval and stores nothing', async (key, text) => {
    const before = storedUserRows().length
    const r = await post({ text, input: 'voice' })
    expect(r.status).toBe(409)
    expect(r.json).toMatchObject({ code: 'voice_hard_stop', hard_stop: key })
    expect(r.json.error).toMatch(/voice can't .*type it/i)
    expect(storedUserRows().length).toBe(before)
  })

  it('the same words TYPED are not refused by the voice gate', async () => {
    const r = await post({ text: 'Pay the vendor invoice of $400 now' })
    expect(r.status).toBe(200)
    const meta = JSON.parse(storedUserRows().at(-1)?.meta ?? '{}')
    expect(meta.input).toBeUndefined()
  })

  it('an unknown input value is a 400', async () => {
    expect((await post({ text: 'hello', input: 'telepathy' })).status).toBe(400)
  })

  it('ordinary dictation is not refused; the classifier is cautious near a hard-stop object', () => {
    expect(voiceHardStop('fix the deploy script')).toBeNull()
    expect(voiceHardStop('summarise this week and draft a reply to Sam')).toBeNull()
    // Same rule as Running work commands: a verb near "DNS" is refused even for
    // docs. A false refusal costs one retype; a false allow would be a bypass.
    expect(voiceHardStop('update the DNS docs page')?.key).toBe('dns_access')
  })
})

describe('voice turns cannot run hard-stop tools (obj 901870)', () => {
  const ctx = (voiceTurn: boolean) => ({ userId: OWNER, username: 'user2', workspace: WS, agent: { slug: 'operation-kit-dev', name: 'Dev' }, kbRoot: TMP_KB, voiceTurn }) as Loose

  it.each(Object.keys(VOICE_REFUSED_TOOLS))('refuses %s on a voice turn before any other gate', async fn => {
    await expect(runChatTool(ctx(true), fn, {})).rejects.toBeInstanceOf(ToolUseError)
    await expect(runChatTool(ctx(true), fn, {})).rejects.toThrow(/came from dictation.*type the request/i)
  })

  it('a typed turn is not refused by the voice gate (other gates still apply)', async () => {
    for (const fn of Object.keys(VOICE_REFUSED_TOOLS)) {
      let msg = ''
      try { await runChatTool(ctx(false), fn, {}) } catch (e) { msg = e instanceof Error ? e.message : String(e) }
      expect(msg).not.toMatch(/dictation/)
    }
  })

  it('ordinary tools are untouched on a voice turn', () => {
    expect(voiceToolRefusal('search')).toBeNull()
    expect(voiceToolRefusal('dev_merge_pr')).toBeNull()
  })

  it('a turn delivering a dictated message carries voiceTurn into the tool context', async () => {
    const engine = fs.readFileSync(path.join(__dirname, '..', 'services', 'agent-chat', 'engine.ts'), 'utf8')
    expect(engine).toMatch(/voiceTurn: incoming\.some\(r => r\.meta\?\.input === 'voice'\)/)
  })
})
