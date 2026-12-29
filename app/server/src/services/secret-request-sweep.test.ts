/**
 * obj 902836 follow-up — a pending secret request whose name is already
 * available to the card is cleared (at save time, at boot and on the tick), and
 * Needs you > Blocked work stops listing the card. Repro of #902733 / #902681:
 * finished cards still read "Needs secret" although the names were saved.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { NeedsSecretItem } from '@operationkit/shared'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-secret-sweep-902836-'))
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'test-secret-902836'
process.env.TRANSCRIPT_DIR = TMP
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64')
process.env.CC_REDACT_ENV_FILES = ''

const { initDb, getDb } = await import('../db/index.js')
const { setSecret, onSecretSaved } = await import('./secrets-store.js')
const { sweepSatisfiedSecretRequests, requestSatisfied } = await import('./secret-request-sweep.js')
const { listHumanBlockers } = await import('./needs-you-blockers.js')

const OWNER = 31
const WS = 'ws-sweep'
const VALUE = 'sweep_value_never_echoed_902836'
const SAVED_NAME = 'TWENTY_BD_KEY_902836'
const OTHER_NAME = 'GHL_LOC_902836'

type NeedsSecretRow = { needs_secret: string | null }
type StatusRow = { status: string }

const item = (name: string, extra: Record<string, unknown> = {}) => ({ name, reason: 'needed for the export', requested_at: '2026-12-10 10:00:00', ...extra })

function addCard(needs: unknown[], over: Record<string, unknown> = {}): number {
  const row = { title: 'card', status: 'review', workspace: WS, project: 'app', created_by: OWNER, agent_context: 'general', needs_secret: JSON.stringify(needs), ...over }
  const cols = Object.keys(row)
  return Number(getDb().prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...cols.map(c => (row as Record<string, unknown>)[c])).lastInsertRowid)
}
const pendingNames = (id: number) => {
  const raw = (getDb().prepare('SELECT needs_secret FROM objectives WHERE id = ?').get(id) as NeedsSecretRow).needs_secret
  return raw ? (JSON.parse(raw) as Array<{ name: string }>).map(i => i.name) : []
}
const save = (key: string) => setSecret({ scope: { scopeType: 'workspace', workspace: WS }, key, value: VALUE, actorUserId: OWNER })

beforeAll(() => { initDb() })
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }) })
beforeEach(() => {
  const db = getDb()
  db.exec('DELETE FROM objectives; DELETE FROM secrets; DELETE FROM users; DELETE FROM activity_log;')
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'owner', 'x', 'admin')`).run(OWNER)
  db.prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(WS, WS)
})

describe('stale secret requests', () => {
  it('a saved name is cleared; an unsaved one stays; Blocked work stops listing the card once nothing is pending', async () => {
    save(SAVED_NAME)
    const id = addCard([item(SAVED_NAME), item(OTHER_NAME)])
    const before = await listHumanBlockers(getDb(), { id: OWNER, role: 'admin' }, { workspace: WS })
    expect(before.cards.find(c => c.id === id)?.needs_secret_names).toEqual([SAVED_NAME, OTHER_NAME])

    const r = sweepSatisfiedSecretRequests(getDb())
    expect(r.cleared).toEqual([{ objective_id: id, names: [SAVED_NAME], why: 'available' }])
    expect(pendingNames(id)).toEqual([OTHER_NAME])

    save(OTHER_NAME)
    sweepSatisfiedSecretRequests(getDb())
    expect(pendingNames(id)).toEqual([])
    const after = await listHumanBlockers(getDb(), { id: OWNER, role: 'admin' }, { workspace: WS })
    expect(after.cards.find(c => c.id === id)).toBeUndefined()

    // Status is untouched: clearing never restarts a card.
    expect((getDb().prepare('SELECT status FROM objectives WHERE id = ?').get(id) as StatusRow).status).toBe('review')
    const everything = JSON.stringify([getDb().prepare('SELECT * FROM objectives').all(), getDb().prepare('SELECT * FROM activity_log').all()])
    expect(everything).not.toContain(VALUE)
    expect(everything).toContain('already saved and available to this card')
  })

  it('clears at save time through onSecretSaved (the hook the host wires)', async () => {
    const id = addCard([item(SAVED_NAME)], { status: 'working' })
    const off = onSecretSaved(e => sweepSatisfiedSecretRequests(getDb(), { workspace: e.workspace }))
    try {
      save(SAVED_NAME)
      expect(pendingNames(id)).toEqual([SAVED_NAME]) // after the write, not inside it
      await new Promise(r => setImmediate(r))
      expect(pendingNames(id)).toEqual([])
    } finally {
      off()
    }
  })

  it('a login request is answered when every required field is saved', () => {
    const login = item('GROK_902836', { kind: 'login', fields: [{ key: 'USERNAME', label: 'Username' }, { key: 'PASSWORD', label: 'Password', sensitive: true }, { key: 'TOTP', label: 'TOTP', optional: true }] })
    const id = addCard([login])
    save('GROK_902836_USERNAME')
    sweepSatisfiedSecretRequests(getDb())
    expect(pendingNames(id)).toEqual(['GROK_902836'])
    save('GROK_902836_PASSWORD')
    sweepSatisfiedSecretRequests(getDb())
    expect(pendingNames(id)).toEqual([])
  })

  it('a finished card drops its pending requests; a saved name the agent may not hold is kept', () => {
    const done = addCard([item(OTHER_NAME)], { status: 'done' })
    save(SAVED_NAME)
    const policy = addCard([item(SAVED_NAME)])
    const r = sweepSatisfiedSecretRequests(getDb(), { holds: () => () => false })
    expect(r.cleared).toEqual([{ objective_id: done, names: [OTHER_NAME], why: 'finished' }])
    expect(pendingNames(policy)).toEqual([SAVED_NAME])
  })

  it('requestSatisfied: token by name; login needs every required field', () => {
    const held = new Set(['A', 'L_USER'])
    const holds = (n: string) => held.has(n)
    expect(requestSatisfied(item('A') as unknown as NeedsSecretItem, holds)).toBe(true)
    expect(requestSatisfied(item('B') as unknown as NeedsSecretItem, holds)).toBe(false)
    expect(requestSatisfied(item('L', { kind: 'login', fields: [{ key: 'USER', label: 'u' }, { key: 'PASS', label: 'p' }] }) as unknown as NeedsSecretItem, holds)).toBe(false)
    expect(requestSatisfied(item('L', { kind: 'login', fields: [{ key: 'USER', label: 'u' }, { key: 'PASS', label: 'p', optional: true }] }) as unknown as NeedsSecretItem, holds)).toBe(true)
  })
})
