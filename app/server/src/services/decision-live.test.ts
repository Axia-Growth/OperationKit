// obj 902546: a decision raised, answered, withdrawn or replaced pings every
// open tab (`decisions_changed`) so the Needs you badges re-read at once instead
// of on their 30 s poll. Ids and workspace slugs only, and a member's socket
// only hears decisions in a workspace they belong to.
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'

// ws/index.ts loads node-pty for the shell socket; nothing here opens one.
vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no pty in this test') } }))
import fs from 'fs'
import os from 'os'
import path from 'path'

process.env.JWT_SECRET = 'test-secret-decision-live-xxxxxxxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-decision-live-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

const { initDb, getDb } = await import('../db/index.js')
const { raiseDecision, recordChoice, withdrawDecision } = await import('./decisions.js')
const { onDecisionsChanged, noteDecisionsChanged } = await import('./decision-live.js')
const { shouldDeliver } = await import('../ws/index.js')
type DecisionsChanged = import('./decision-live.js').DecisionsChanged
type ConnectedClient = import('../ws/index.js').ConnectedClient
type ServerMessage = import('@operationkit/shared').ServerMessage

const BRIEFING = {
  context: 'A batch is ready.',
  question: 'Send the batch today?',
  options: [
    { key: 'A', label: 'Send', pros: ['Fast'], cons: ['No second look'], next: 'I send it.' },
    { key: 'B', label: 'Hold', pros: ['Safer'], cons: ['Slower'], next: 'I wait.' },
  ],
  recommended: 'A',
  recommended_why: 'It is ready.',
}

let card = 0
const seen: DecisionsChanged[] = []
let off: () => void = () => {}

beforeAll(() => {
  initDb()
  card = Number(
    getDb()
      .prepare("INSERT INTO objectives (title, description, workspace, status, type, category, updated_at) VALUES ('Live ping card', 'x', 'growth', 'working', 'task', 'general', datetime('now'))")
      .run().lastInsertRowid,
  )
  off = onDecisionsChanged(e => seen.push(e))
})

afterAll(() => {
  off()
  try { fs.unlinkSync(TMP_DB) } catch { /* gone */ }
})

afterEach(() => {
  seen.length = 0
})

/** Listeners run on setImmediate, after the write's transaction. */
const tick = () => new Promise(r => setImmediate(r))

function raise(): number {
  const r = raiseDecision(getDb(), { objective_id: card, workspace: 'growth', source: 'bot', agent_slug: 'dev', briefing: BRIEFING })
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.decision.id
}

describe('decisions_changed ping (obj 902546)', () => {
  it('answering a decision pings its id and workspace', async () => {
    const id = raise()
    await tick()
    seen.length = 0
    recordChoice(getDb(), id, { choice: 'A', by: 'admin' })
    expect(seen).toEqual([]) // deferred: never inside the caller's write
    await tick()
    expect(seen).toEqual([{ ids: [id], workspaces: ['growth'] }])
  })

  it('raising a new ask pings both it and the open ask it replaced', async () => {
    const first = raise()
    await tick()
    seen.length = 0
    const second = raise()
    await tick()
    expect(seen).toHaveLength(1)
    expect(seen[0].ids.sort()).toEqual([first, second].sort())
  })

  it('withdrawing pings too; a bad id list pings nothing', async () => {
    const id = raise()
    await tick()
    seen.length = 0
    withdrawDecision(getDb(), id, 'not needed')
    await tick()
    expect(seen).toEqual([{ ids: [id], workspaces: ['growth'] }])
    seen.length = 0
    noteDecisionsChanged(getDb(), [0, -1, Number.NaN])
    await tick()
    expect(seen).toEqual([])
  })

  it('a member hears it only for their own workspace; an admin always does', () => {
    const msg: ServerMessage = { type: 'decisions_changed', payload: { ids: [1], workspaces: ['growth'] } }
    const client = (role: 'admin' | 'member', ws: string[], viewed?: string) =>
      ({ ws: {} as never, userId: 7, role, workspaces: new Set(ws), viewedWorkspace: viewed }) as ConnectedClient
    expect(shouldDeliver(msg, client('member', ['growth']))).toBe(true)
    expect(shouldDeliver(msg, client('member', ['other']))).toBe(false)
    // The admin badge counts across workspaces, so a narrowed view still hears it.
    expect(shouldDeliver(msg, client('admin', [], 'other'))).toBe(true)
  })
})
