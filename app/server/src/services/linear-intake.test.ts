/**
 * Issue 21 — Linear intake: an issue moved into Todo files one queued card in the
 * mapped workspace; the hold label and unfinished blockers hold it; a blocker
 * finishing releases it; a person's own hold is never touched; the switch, the
 * route and the hourly cap gate filing; signatures and timestamps are checked.
 * Real SQLite via initDb(). No network, no session spawn.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP_DB = path.join(os.tmpdir(), `cc-linear-intake-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-linear-intake'

const { initDb, getDb } = await import('../db/index.js')
const li = await import('./linear-intake.js')

const WS = 'godfrey'
type Issue = Parameters<typeof li.handleLinearIssue>[2]

function issue(over: Partial<Issue> = {}): Issue {
  return {
    id: 'iss-16',
    identifier: 'KUM-16',
    title: 'Setup',
    description: 'In the repo lynexdenhund/godfrey-app, do the card in ops/cards/setup.md on main.',
    url: 'https://linear.app/kumpelventures/issue/KUM-16/setup',
    stateName: 'Todo',
    stateType: 'unstarted',
    teamKey: 'KUM',
    projectId: 'proj-mvp',
    labels: [],
    blockers: [],
    ...over,
  }
}

const handle = (i: Issue, now?: Date) => li.handleLinearIssue(getDb(), WS, i, { agentContext: 'general', now })
const card = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Record<string, unknown>

beforeAll(() => {
  initDb()
})

afterAll(() => {
  try { getDb().close() } catch { /* closed */ }
  for (const s of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(`${TMP_DB}${s}`) } catch { /* gone */ }
  }
})

beforeEach(() => {
  const db = getDb()
  db.exec("DELETE FROM linear_issues; DELETE FROM linear_intake_routes; DELETE FROM linear_deliveries; DELETE FROM objectives WHERE origin = 'linear'")
  db.exec("DELETE FROM settings WHERE key LIKE 'linear_intake_%'")
  db.prepare("INSERT INTO settings (key, value) VALUES ('linear_intake_enabled', '1')").run()
  li.createLinearRoute(db, { workspace: WS, project: 'godfrey-app', teamKey: 'KUM', linearProjectId: null, createdBy: null })
})

describe('filing', () => {
  it('files one queued task card when an issue is in Todo', () => {
    const r = handle(issue())
    expect(r.outcome).toBe('filed')
    const c = card(r.objective_id!)
    expect(c.status).toBe('queue')
    expect(c.type).toBe('task')
    expect(c.workspace).toBe(WS)
    expect(c.project).toBe('godfrey-app')
    expect(c.origin).toBe('linear')
    expect(c.queue_hold).toBeNull()
    expect(String(c.description)).toContain('KUM-16')
    expect(String(c.description)).toContain('ops/cards/setup.md')
  })

  it('does not file twice for the same issue', () => {
    const first = handle(issue())
    const again = handle(issue())
    expect(again.outcome).toBe('updated')
    expect(again.objective_id).toBe(first.objective_id)
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM objectives WHERE origin = 'linear'").get() as { n: number }).n).toBe(1)
  })

  it('only records an issue that is not in the start state', () => {
    expect(handle(issue({ stateName: 'Backlog', stateType: 'backlog' })).outcome).toBe('recorded')
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM objectives WHERE origin = 'linear'").get() as { n: number }).n).toBe(0)
  })

  it('files nothing for a team with no route', () => {
    expect(handle(issue({ teamKey: 'OTHER' })).outcome).toBe('unmapped')
  })

  it('files nothing while the switch is off', () => {
    getDb().prepare("UPDATE settings SET value = '0' WHERE key = 'linear_intake_enabled'").run()
    expect(handle(issue()).outcome).toBe('disabled')
  })

  it('files nothing for an issue with the hold label', () => {
    expect(handle(issue({ labels: ['Light', 'Hold'] })).outcome).toBe('held')
  })

  it('caps new cards per workspace per hour', () => {
    getDb().prepare("INSERT INTO settings (key, value) VALUES ('linear_intake_max_cards_per_hour', '2')").run()
    expect(handle(issue({ id: 'a', identifier: 'KUM-1' })).outcome).toBe('filed')
    expect(handle(issue({ id: 'b', identifier: 'KUM-2' })).outcome).toBe('filed')
    expect(handle(issue({ id: 'c', identifier: 'KUM-3' })).outcome).toBe('rate_limited')
  })

  it('a project route wins over a team-wide route', () => {
    li.createLinearRoute(getDb(), { workspace: WS, project: 'other-repo', teamKey: 'KUM', linearProjectId: 'proj-other', createdBy: null })
    const r = handle(issue({ projectId: 'proj-other' }))
    expect(card(r.objective_id!).project).toBe('other-repo')
  })
})

describe('holds', () => {
  it('holds a card until its blocker is done in Linear', () => {
    handle(issue({ id: 'iss-16', identifier: 'KUM-16', stateName: 'In Progress', stateType: 'started' }))
    const r = handle(issue({ id: 'iss-17', identifier: 'KUM-17', title: 'Foundations', blockers: [{ id: 'iss-16', identifier: 'KUM-16', stateType: 'started' }] }))
    expect(card(r.objective_id!).queue_hold).toBe('Linear: waiting on KUM-16')

    const released = handle(issue({ id: 'iss-16', identifier: 'KUM-16', stateName: 'Done', stateType: 'completed' }))
    expect(released.changed).toContain(r.objective_id)
    expect(card(r.objective_id!).queue_hold).toBeNull()
  })

  it('a blocker whose card is done counts as done', () => {
    const blocker = handle(issue({ id: 'iss-16', identifier: 'KUM-16' }))
    const r = handle(issue({ id: 'iss-17', identifier: 'KUM-17', blockers: [{ id: 'iss-16', identifier: 'KUM-16', stateType: 'unstarted' }] }))
    expect(card(r.objective_id!).queue_hold).toBe('Linear: waiting on KUM-16')
    getDb().prepare("UPDATE objectives SET status = 'done' WHERE id = ?").run(blocker.objective_id)
    li.recomputeLinearHolds(getDb(), WS)
    expect(card(r.objective_id!).queue_hold).toBeNull()
  })

  it('holds a queued card when the hold label is added later, and releases it when removed', () => {
    const r = handle(issue())
    handle(issue({ labels: ['hold'] }))
    expect(card(r.objective_id!).queue_hold).toBe('Linear: the issue has the hold label')
    handle(issue({ labels: [] }))
    expect(card(r.objective_id!).queue_hold).toBeNull()
  })

  it("never overwrites or clears a person's own hold", () => {
    const r = handle(issue({ blockers: [{ id: 'x', identifier: 'KUM-9', stateType: 'started' }] }))
    getDb().prepare("UPDATE objectives SET queue_hold = 'Josiah: wait for Greg' WHERE id = ?").run(r.objective_id)
    handle(issue({ blockers: [] }))
    expect(card(r.objective_id!).queue_hold).toBe('Josiah: wait for Greg')
  })
})

describe('webhook checks', () => {
  const secret = 'whsec_test'
  const body = Buffer.from(JSON.stringify({ type: 'Issue', action: 'update', data: { id: 'iss-16' }, webhookTimestamp: 1_000_000 }))
  const sig = crypto.createHmac('sha256', secret).update(body).digest('hex')

  it('accepts the right signature and refuses a wrong or missing one', () => {
    expect(li.verifyLinearSignature(body, sig, secret)).toBe(true)
    expect(li.verifyLinearSignature(body, sig.replace(/^./, c => (c === 'a' ? 'b' : 'a')), secret)).toBe(false)
    expect(li.verifyLinearSignature(body, undefined, secret)).toBe(false)
    expect(li.verifyLinearSignature(Buffer.concat([body, Buffer.from(' ')]), sig, secret)).toBe(false)
  })

  it('refuses a timestamp more than a minute away', () => {
    expect(li.isFresh({ webhookTimestamp: 1_000_000 }, 1_030_000)).toBe(true)
    expect(li.isFresh({ webhookTimestamp: 1_000_000 }, 1_070_000)).toBe(false)
    expect(li.isFresh({}, 1_000_000)).toBe(false)
  })

  it('handles a delivery id once', () => {
    expect(li.markDelivery(getDb(), WS, 'd-1')).toBe(true)
    expect(li.markDelivery(getDb(), WS, 'd-1')).toBe(false)
  })
})

describe('reading Linear', () => {
  it('maps the API answer, keeping only "blocks" relations as blockers', async () => {
    const fake = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          issue: {
            id: 'iss-17', identifier: 'KUM-17', title: 'Foundations', description: 'do it', url: 'u',
            state: { name: 'Todo', type: 'unstarted' }, team: { key: 'KUM' }, project: { id: 'p' },
            labels: { nodes: [{ name: 'Light' }] },
            inverseRelations: { nodes: [
              { type: 'blocks', issue: { id: 'iss-16', identifier: 'KUM-16', state: { type: 'started' } } },
              { type: 'related', issue: { id: 'iss-9', identifier: 'KUM-9', state: { type: 'started' } } },
            ] },
          },
        },
      }),
    })
    const got = await li.fetchLinearIssue('key', 'iss-17', fake)
    expect(got?.blockers).toEqual([{ id: 'iss-16', identifier: 'KUM-16', stateType: 'started' }])
    expect(got?.labels).toEqual(['Light'])
    expect(got?.teamKey).toBe('KUM')
  })

  it('throws on an API error so the caller logs it', async () => {
    const fake = async () => ({ ok: false, status: 401, json: async () => ({}) })
    await expect(li.fetchLinearIssue('bad', 'x', fake)).rejects.toThrow('401')
  })
})

describe('secrets', () => {
  it('keeps the Linear webhook secret and API key away from card sessions', async () => {
    const { isServerOnlySecretKey } = await import('./secrets-store.js')
    expect(isServerOnlySecretKey(li.WEBHOOK_SECRET_KEY)).toBe(true)
    expect(isServerOnlySecretKey(li.API_KEY_KEY)).toBe(true)
  })
})

describe('settings', () => {
  it('switches intake on and off and sets the hourly cap', () => {
    expect(li.setLinearIntakeSettings(getDb(), { enabled: false })).toEqual({ enabled: false, max_cards_per_hour: 30 })
    expect(handle(issue()).outcome).toBe('disabled')
    expect(li.setLinearIntakeSettings(getDb(), { enabled: true, maxCardsPerHour: 5 })).toEqual({ enabled: true, max_cards_per_hour: 5 })
    expect(handle(issue()).outcome).toBe('filed')
  })
})
