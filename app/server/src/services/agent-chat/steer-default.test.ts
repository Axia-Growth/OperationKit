import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

/*
 * A follow-up sent while a bot is working steers the run by default — obj 905389.
 *
 *   1. Steer (default): a plain message sent while a run is working is handed
 *      to THAT run at its next step boundary. No second run starts. It is
 *      handed over exactly once, and never between a tool call and its result.
 *   2. Queue: a message sent with Queue waits and runs as its own next turn,
 *      only after the running one ended.
 *   3. After Stop, waiting messages are held. Two actions exist and both end
 *      with nothing held: Send now (delivered) and Discard (removed).
 *
 * The provider stub is a GATE (as in turn-queue.test.ts): a model call sits
 * inside it until the test releases it, so "mid-run" is a real state.
 */
process.env.JWT_SECRET = 'test-secret-steer-default-xxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-steer-default-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
const TMP_AGENTS = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-steer-default-agents-'))
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-steer-default-kb-'))
process.env.AGENT_FILES_DIR = TMP_AGENTS
process.env.KNOWLEDGE_BASE_DIR = TMP_KB

const { initDb, getDb } = await import('../../db/index.js')
const { findAgent, listMessages, laneTurnState, runTurn, stopTurn, submitMessage, whenLaneIdle, releaseHeldMessages, discardHeldMessages, drainLaneQueue } = await import('./engine.js')
const { MAIN_LANE } = await import('./threads.js')
const { default: router } = await import('../../routes/agent-chat.js')

const OWNER = 2
const SLUG = 'helper'
const ENV = { ANTHROPIC_API_KEY: 'k', AGENT_CHAT_PROVIDER: 'anthropic' } as NodeJS.ProcessEnv

type Body = { messages: { role: string; content: unknown }[] }

/**
 * A provider that holds every request until `release()` (or the request's
 * abort signal fires — which is how Stop reaches the provider). Each request
 * body is recorded; `arrived` resolves when the nth request is inside.
 */
const providers: { release: () => void }[] = []
function gatedProvider(script: unknown[] = []) {
  const bodies: Body[] = []
  const self = { release: () => {} }
  providers.push(self)
  const waiters: { n: number; resolve: () => void }[] = []
  let open: (() => void)[] = []
  const f = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body
    bodies.push(body)
    for (const w of waiters.filter(x => bodies.length >= x.n)) w.resolve()
    await new Promise<void>((resolve, reject) => {
      open.push(resolve)
      init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
    })
    const last = body.messages.at(-1)
    const scripted = script.shift()
    return new Response(JSON.stringify(scripted ?? { content: [{ type: 'text', text: `answer to ${JSON.stringify(last?.content)}` }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return {
    fetch: f,
    bodies,
    /** Resolves once `n` requests have reached the provider. */
    arrived: (n: number) => new Promise<void>(resolve => (bodies.length >= n ? resolve() : waiters.push({ n, resolve }))),
    /** Let every request currently inside answer. */
    release: (self.release = () => { const o = open; open = []; o.forEach(r => r()) }),
  }
}

/**
 * The user text the model was handed in one request, in order. Providers may
 * merge consecutive user turns into one message with several text blocks (the
 * Anthropic adapter does), so this flattens to one entry per text block.
 */
const userLines = (b: Body) =>
  b.messages
    .filter(m => m.role === 'user')
    .flatMap(m => (typeof m.content === 'string' ? [m.content] : Array.isArray(m.content) ? m.content.filter(x => x && typeof x === 'object' && 'text' in x).map(x => String((x as { text: unknown }).text)) : [JSON.stringify(m.content)]))

const agent = () => ({ ...findAgent(SLUG)!, provider: 'anthropic' as const })
const turn = (text: string, p: ReturnType<typeof gatedProvider>, lane = MAIN_LANE) =>
  runTurn({ userId: OWNER, username: 'user2', agent: agent(), text, lane, env: ENV, deps: { fetch: p.fetch } })
const submit = (text: string, opts: { queueNext?: boolean } = {}) =>
  submitMessage({ userId: OWNER, username: 'user2', agent: agent(), text, lane: MAIN_LANE, env: ENV, ...opts })
const lane = (l = MAIN_LANE) => listMessages(OWNER, SLUG, { lane: l })

let server: http.Server
let baseUrl: string

async function call(method: string, p: string, body?: unknown) {
  const token = jwt.sign({ id: OWNER, username: 'user2', role: 'member' }, process.env.JWT_SECRET as string, { expiresIn: '1h' })
  const res = await fetch(`${baseUrl}/api/agent-chat${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: `token=${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user2', 'x', 'member')`).run(OWNER)
  fs.mkdirSync(path.join(TMP_AGENTS, SLUG))
  fs.writeFileSync(
    path.join(TMP_AGENTS, SLUG, 'agent.yaml'),
    'name: Helper\nsystem_prompt: You help.\nknowledge_folders: []\ntools: [list_folders]\ncolour: blue\nversion: 1.0.0\nauthor: Test\nprovider: anthropic\n',
  )
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/agent-chat', router)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

beforeEach(async () => {
  await whenLaneIdle(OWNER, SLUG)
  getDb().prepare('DELETE FROM agent_chat_messages').run()
  getDb().prepare('DELETE FROM agent_chat_threads').run()
})

// A failed assertion must not leave a turn parked in the gate for the next case.
afterEach(async () => {
  stopTurn(OWNER, SLUG, MAIN_LANE, { dropQueued: true })
  for (const p of providers.splice(0)) p.release()
  await whenLaneIdle(OWNER, SLUG)
})

afterAll(async () => {
  await whenLaneIdle(OWNER, SLUG)
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
  fs.rmSync(TMP_AGENTS, { recursive: true, force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})

const TOOL_CALL = { content: [{ type: 'tool_use', id: 'toolu_1', name: 'list_folders', input: {} }], stop_reason: 'tool_use' }
const shape = () => lane().map(m => (m.role === 'user' ? `user:${m.content}` : m.role))
const drainNow = (p: ReturnType<typeof gatedProvider>) => drainLaneQueue({ userId: OWNER, username: 'user2', agent: agent(), lane: MAIN_LANE, env: ENV, deps: { fetch: p.fetch } })

describe('steer by default (obj 905389)', () => {
  it('a message sent while the run writes its answer joins that same run: no second run starts', async () => {
    const p = gatedProvider()
    const run = turn('first', p)
    await p.arrived(1)

    const r = await submit('second')
    expect(r).toMatchObject({ queued: true, steer: true })
    expect(r.messages[0].meta).toMatchObject({ queued: true })
    expect(r.messages[0].meta?.queue_next).toBeUndefined()

    p.release()
    // The SAME run makes the next model call, now with the new message in it.
    await p.arrived(2)
    expect(laneTurnState(OWNER, SLUG)).toEqual({ running: true, queued: 0, held: 0 })
    expect(userLines(p.bodies[1])).toEqual(['first', 'second'])
    expect(p.bodies[1].messages.map(m => m.role)).toEqual(['user', 'assistant', 'user'])
    p.release()
    const done = await run
    await whenLaneIdle(OWNER, SLUG)

    // One run produced everything: both messages and both answers come back from the one runTurn call.
    expect(done.messages.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(p.bodies).toHaveLength(2)
    expect(shape()).toEqual(['user:first', 'assistant', 'user:second', 'assistant'])
    const second = lane().find(m => m.content === 'second')!
    expect(second.meta).toMatchObject({ steered: true })
    expect(second.meta?.queued).toBeUndefined()
    expect(laneTurnState(OWNER, SLUG)).toEqual({ running: false, queued: 0, held: 0 })
  })

  it('a run that is mid tool call gets the message after the tool result, exactly once', async () => {
    const p = gatedProvider([TOOL_CALL])
    const run = turn('look around', p)
    await p.arrived(1)
    // Sent while the model is still deciding on its tool call.
    expect(await submit('also check the audits folder')).toMatchObject({ queued: true, steer: true })
    p.release()
    await p.arrived(2)

    // The tool round is complete in what the model sees: call, result, THEN the person's message.
    const sent = p.bodies[1].messages
    const flat = JSON.stringify(sent)
    expect(flat.indexOf('tool_use')).toBeGreaterThan(-1)
    expect(flat.indexOf('tool_result')).toBeGreaterThan(flat.indexOf('tool_use'))
    expect(flat.indexOf('also check the audits folder')).toBeGreaterThan(flat.indexOf('tool_result'))
    expect(flat.split('also check the audits folder')).toHaveLength(2)
    p.release()
    const done = await run
    await whenLaneIdle(OWNER, SLUG)

    expect(shape()).toEqual(['user:look around', 'tool', 'user:also check the audits folder', 'assistant'])
    expect(done.messages.map(m => m.role)).toEqual(['user', 'tool', 'user', 'assistant'])
    // Never lost, never doubled: one stored row, and no later run for it.
    expect(lane().filter(m => m.content === 'also check the audits folder')).toHaveLength(1)
    expect(p.bodies).toHaveLength(2)
    expect(laneTurnState(OWNER, SLUG)).toEqual({ running: false, queued: 0, held: 0 })
  })

  it('several steered messages reach the run in the order they were sent', async () => {
    const p = gatedProvider()
    const run = turn('one', p)
    await p.arrived(1)
    for (const t of ['two', 'three']) await submit(t)
    p.release()
    await p.arrived(2)
    expect(userLines(p.bodies[1])).toEqual(['one', 'two', 'three'])
    p.release()
    await run
    await whenLaneIdle(OWNER, SLUG)
    expect(shape()).toEqual(['user:one', 'assistant', 'user:two', 'user:three', 'assistant'])
  })
})

describe('Queue (obj 905389)', () => {
  it('holds the message while the run works and starts it as a separate next turn after the run ends', async () => {
    const p = gatedProvider()
    const run = turn('first', p)
    await p.arrived(1)

    const r = await submit('later', { queueNext: true })
    expect(r).toMatchObject({ queued: true, steer: false })
    expect(r.messages[0].meta).toMatchObject({ queued: true, queue_next: true })

    p.release()
    const done = await run
    // The running turn ended WITHOUT the queued message: it never saw it.
    expect(done.messages.map(m => m.role)).toEqual(['user', 'assistant'])
    expect(userLines(p.bodies[0])).toEqual(['first'])

    // Only now does it start, as its own turn.
    await p.arrived(2)
    expect(userLines(p.bodies[1])).toEqual(['first', 'later'])
    p.release()
    await whenLaneIdle(OWNER, SLUG)
    expect(shape()).toEqual(['user:first', 'assistant', 'user:later', 'assistant'])
    const later = lane().find(m => m.content === 'later')!
    expect(later.meta?.steered).toBeUndefined()
    expect(later.meta?.queue_next).toBeUndefined()
    expect(laneTurnState(OWNER, SLUG)).toEqual({ running: false, queued: 0, held: 0 })
  })

  it('a steered message sent after a queued one keeps its place: it does not jump the queue', async () => {
    const p = gatedProvider()
    const run = turn('first', p)
    await p.arrived(1)
    await submit('queued one', { queueNext: true })
    await submit('typed after')
    p.release()
    const done = await run
    expect(done.messages.map(m => m.role)).toEqual(['user', 'assistant'])
    await p.arrived(2)
    expect(userLines(p.bodies[1])).toEqual(['first', 'queued one', 'typed after'])
    p.release()
    await whenLaneIdle(OWNER, SLUG)
  })
})

describe('held messages after Stop: Send now and Discard (obj 905389)', () => {
  const stopWithTwoWaiting = async () => {
    const p = gatedProvider()
    const run = turn('first', p)
    await p.arrived(1)
    await submit('steer me')
    await submit('queue me', { queueNext: true })
    const s = stopTurn(OWNER, SLUG)
    expect(s).toMatchObject({ stopped: true, held: 2, queued: 2 })
    await run
    await whenLaneIdle(OWNER, SLUG)
    // Stop means stop: neither message reached the model, steered or queued.
    expect(p.bodies).toHaveLength(1)
    expect(laneTurnState(OWNER, SLUG)).toEqual({ running: false, queued: 2, held: 2 })
    return p
  }

  it('Discard removes them: nothing is sent and nothing stays held', async () => {
    const p = await stopWithTwoWaiting()
    expect(discardHeldMessages(OWNER, SLUG)).toBe(2)
    expect(laneTurnState(OWNER, SLUG)).toEqual({ running: false, queued: 0, held: 0 })
    expect(lane().map(m => m.content)).not.toContain('steer me')
    expect(lane().map(m => m.content)).not.toContain('queue me')
    drainNow(p)
    await whenLaneIdle(OWNER, SLUG)
    expect(p.bodies).toHaveLength(1)
  })

  it('Send now delivers them in order as a new turn: nothing stays held', async () => {
    const p = await stopWithTwoWaiting()
    expect(releaseHeldMessages(OWNER, SLUG)).toBe(2)
    drainNow(p)
    await p.arrived(2)
    expect(userLines(p.bodies[1]).slice(-2)).toEqual(['steer me', 'queue me'])
    p.release()
    await whenLaneIdle(OWNER, SLUG)
    expect(laneTurnState(OWNER, SLUG)).toEqual({ running: false, queued: 0, held: 0 })
    expect(lane().some(m => m.meta?.held || m.meta?.queued)).toBe(false)
    expect(lane().filter(m => m.content === 'steer me')).toHaveLength(1)
  })

  it('Discard leaves a message that is not held alone', async () => {
    const p = gatedProvider()
    const run = turn('first', p)
    await p.arrived(1)
    await submit('still waiting', { queueNext: true })
    expect(discardHeldMessages(OWNER, SLUG)).toBe(0)
    expect(laneTurnState(OWNER, SLUG)).toEqual({ running: true, queued: 1, held: 0 })
    p.release()
    await run
    await p.arrived(2)
    p.release()
    await whenLaneIdle(OWNER, SLUG)
  })
})

describe('over HTTP (obj 905389)', () => {
  it('POST mid-run steers by default; `queue: true` queues; Stop then POST /queued/discard leaves nothing held', async () => {
    const p = gatedProvider()
    const run = turn('first', p)
    await p.arrived(1)

    const steer = await call('POST', `/agents/${SLUG}/messages`, { text: 'steer over http' })
    expect(steer.status).toBe(202)
    expect(steer.json).toMatchObject({ queued: true, steer: true })
    const queue = await call('POST', `/agents/${SLUG}/messages`, { text: 'queue over http', queue: true })
    expect(queue.status).toBe(202)
    expect(queue.json).toMatchObject({ queued: true, steer: false })
    expect(queue.json.messages[0].meta).toMatchObject({ queued: true, queue_next: true })

    const stop = await call('POST', `/agents/${SLUG}/stop`, {})
    expect(stop.json).toMatchObject({ stopped: true, turn: { queued: 2, held: 2 } })
    await run
    await whenLaneIdle(OWNER, SLUG)

    const discard = await call('POST', `/agents/${SLUG}/queued/discard`, {})
    expect(discard.status).toBe(200)
    expect(discard.json).toEqual({ discarded: 2, turn: { running: false, queued: 0, held: 0 } })
    const after = await call('GET', `/agents/${SLUG}/messages`)
    expect(after.json.messages.some((m: { meta?: { queued?: boolean; held?: boolean } }) => m.meta?.queued || m.meta?.held)).toBe(false)
    expect(p.bodies).toHaveLength(1)
  })
})
