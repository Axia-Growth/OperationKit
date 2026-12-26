// Multiplayer agents, phase 1 (obj 903016): the access function, the ownership
// writes, the boot seed and the switch.
//   - flag off (no row, '0', junk) = 'owner' for every signed-in person (parity);
//   - flag on: the full level matrix on a Private and a Team agent, including the
//     workspace rule and an install admin who cannot read a Private agent;
//   - the seed: Private for a one-person agent, Team for a shared one, idempotent;
//   - writes keep the invariants and are audited.
import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

process.env.JWT_SECRET = 'test-secret-agent-access-xxxxxxx'
const TMP_DB = path.join(os.tmpdir(), `cc-agent-access-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

const { initDb, getDb } = await import('../../db/index.js')
const { seedAgentOwnershipOnce, agentOwnershipPlan, AGENT_OWNERSHIP_SEED_MARKER } = await import('../../db/agent-ownership-seed.js')
const { initAgentMultiplayerSchema } = await import('../../db/schema/agent-multiplayer.js')
const access = await import('./agent-access.js')
const { grantBotWorkspace } = await import('./bot-workspaces.js')

const ADMIN = 1
const OWNER = 2
const VIEWER = 3
const MEMBER = 4
const MANAGER = 5
const STRANGER = 6
const OUTSIDER = 7 // a member row, but shares no workspace with the agent
const WS = 'growth'
const ELSEWHERE = 'other-co'

function setFlag(v: string | null) {
  const db = getDb()
  db.prepare("DELETE FROM settings WHERE key = 'multiplayer_agents_enabled'").run()
  if (v !== null) db.prepare("INSERT INTO settings (key, value) VALUES ('multiplayer_agents_enabled', ?)").run(v)
}

function say(userId: number, slug: string, n = 1) {
  const st = getDb().prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (?, ?, 'user', 'hi')")
  for (let i = 0; i < n; i++) st.run(userId, slug)
}

function audit(slug: string) {
  return getDb().prepare('SELECT event, actor_user_id, detail FROM agent_audit_log WHERE agent_slug = ? ORDER BY id').all(slug) as Array<{ event: string; actor_user_id: number | null; detail: string }>
}

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  const db0 = (() => { initDb(); return getDb() })()
  const users: Array<[number, string]> = [[ADMIN, 'admin'], [OWNER, 'member'], [VIEWER, 'member'], [MEMBER, 'member'], [MANAGER, 'member'], [STRANGER, 'member'], [OUTSIDER, 'member']]
  for (const [id, role] of users) db0.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', ?)`).run(id, `u${id}`, role)
  for (const ws of [WS, ELSEWHERE]) db0.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  for (const id of [OWNER, VIEWER, MEMBER, MANAGER, STRANGER]) {
    db0.prepare(`INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'member')`).run(id, WS)
  }
  db0.prepare(`INSERT INTO user_workspaces (user_id, workspace, role) VALUES (?, ?, 'member')`).run(OUTSIDER, ELSEWHERE)
  for (const slug of ['solo', 'shared', 'fresh', 'team-bot', 'private-bot']) grantBotWorkspace(slug, WS, 'test')
})

beforeEach(() => setFlag(null))

describe('schema', () => {
  it('adds the tables and columns, and a second schema pass changes nothing', () => {
    const db = getDb()
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map(c => c.name)
    expect(cols('agent_chat_messages')).toEqual(expect.arrayContaining(['sender_user_id', 'sender_kind', 'sender_label', 'via', 'via_key_id', 'via_client_id']))
    expect(cols('agent_chat_threads')).toContain('hidden_from_team')
    for (const t of ['agent_chat_bot_meta', 'agent_chat_bot_members', 'agent_audit_log']) expect(cols(t).length).toBeGreaterThan(0)
    const before = Number(db.pragma('schema_version', { simple: true }))
    initAgentMultiplayerSchema(db)
    expect(Number(db.pragma('schema_version', { simple: true }))).toBe(before)
  })

  it('rejects an unknown visibility or level at the database', () => {
    const db = getDb()
    expect(() => db.prepare("INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('x', 'public', 1)").run()).toThrow()
    expect(() => db.prepare("INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES ('x', 1, 'owner')").run()).toThrow()
  })
})

describe('boot seed (spec §10)', () => {
  it('one chatter = Private owned by them; several = Team owned by the first admin with the rest as members; runs once', () => {
    const db = getDb()
    say(OWNER, 'solo', 3)
    say(MEMBER, 'shared', 5)
    say(VIEWER, 'shared', 1)
    say(ADMIN, 'shared', 1)
    db.prepare('DELETE FROM schema_migrations WHERE name = ?').run(AGENT_OWNERSHIP_SEED_MARKER)
    const lines: string[] = []
    const team = seedAgentOwnershipOnce(db, l => lines.push(l))
    expect(team.map(t => t.slug)).toEqual(['shared'])
    expect(lines.join('\n')).toContain('"shared" as TEAM')

    const solo = db.prepare("SELECT visibility, owner_user_id FROM agent_chat_bot_meta WHERE slug = 'solo'").get()
    expect(solo).toEqual({ visibility: 'private', owner_user_id: OWNER })
    const shared = db.prepare("SELECT visibility, owner_user_id FROM agent_chat_bot_meta WHERE slug = 'shared'").get()
    expect(shared).toEqual({ visibility: 'team', owner_user_id: ADMIN })
    const members = db.prepare("SELECT user_id, level FROM agent_chat_bot_members WHERE slug = 'shared' ORDER BY user_id").all()
    expect(members).toEqual([{ user_id: VIEWER, level: 'member' }, { user_id: MEMBER, level: 'member' }])

    const auditCount = (db.prepare('SELECT COUNT(*) AS n FROM agent_audit_log').get() as { n: number }).n
    expect(seedAgentOwnershipOnce(db)).toEqual([])
    expect((db.prepare('SELECT COUNT(*) AS n FROM agent_audit_log').get() as { n: number }).n).toBe(auditCount)
  })

  it('backfills existing person messages as sent by their lane person from the web', () => {
    const db = getDb()
    db.prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (?, 'old', 'user', 'x')").run(OWNER)
    db.prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content) VALUES (?, 'old', 'assistant', 'y')").run(OWNER)
    db.prepare("DELETE FROM schema_migrations WHERE name = 'agent_chat_messages_sender_backfill_v1'").run()
    initAgentMultiplayerSchema(db)
    const rows = db.prepare("SELECT role, sender_user_id, sender_kind, via FROM agent_chat_messages WHERE agent_slug = 'old' ORDER BY id").all()
    expect(rows).toEqual([
      { role: 'user', sender_user_id: OWNER, sender_kind: 'person', via: 'web' },
      { role: 'assistant', sender_user_id: null, sender_kind: null, via: null },
    ])
  })

  it('an agent nobody chatted with plans to the first admin', () => {
    expect(agentOwnershipPlan(getDb(), 'never-used')).toEqual({ slug: 'never-used', visibility: 'private', owner_user_id: ADMIN, members: [] })
  })
})

describe('flag off = today', () => {
  it.each([[null], ['0'], ['yes'], [' 1']])('setting %s: every signed-in person is owner of every agent', v => {
    setFlag(v as string | null)
    expect(access.multiplayerAgentsEnabled()).toBe(false)
    for (const u of [ADMIN, OWNER, VIEWER, STRANGER, OUTSIDER]) {
      expect(access.agentLevel('solo', u)).toBe('owner')
      expect(access.agentLevel('shared', u)).toBe('owner')
      expect(access.agentLevel('brand-new-agent', u)).toBe('owner')
    }
  })

  it('reading a level with the flag off writes nothing', () => {
    access.agentLevel('untouched-agent', OWNER)
    expect(getDb().prepare("SELECT 1 FROM agent_chat_bot_meta WHERE slug = 'untouched-agent'").get()).toBeUndefined()
  })
})

describe('flag on: access matrix (spec §5)', () => {
  beforeAll(() => {
    const db = getDb()
    db.prepare("INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('private-bot', 'private', ?)").run(OWNER)
    db.prepare("INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES ('team-bot', 'team', ?)").run(OWNER)
    for (const [uid, level] of [[VIEWER, 'viewer'], [MEMBER, 'member'], [MANAGER, 'manager'], [OUTSIDER, 'member']] as const) {
      db.prepare('INSERT INTO agent_chat_bot_members (slug, user_id, level) VALUES (?, ?, ?)').run('team-bot', uid, level)
    }
  })

  it('Team agent: each person gets their level; strangers, admins without a row and out-of-workspace members get none', () => {
    setFlag('1')
    const got = Object.fromEntries([ADMIN, OWNER, VIEWER, MEMBER, MANAGER, STRANGER, OUTSIDER].map(u => [u, access.agentLevel('team-bot', u)]))
    expect(got).toEqual({
      [ADMIN]: 'none', [OWNER]: 'owner', [VIEWER]: 'viewer', [MEMBER]: 'member',
      [MANAGER]: 'manager', [STRANGER]: 'none', [OUTSIDER]: 'none',
    })
  })

  it('Private agent: only the owner; an install admin cannot read it but may administer it', () => {
    setFlag('1')
    expect(access.agentLevel('private-bot', OWNER)).toBe('owner')
    for (const u of [ADMIN, VIEWER, MEMBER, STRANGER]) expect(access.agentLevel('private-bot', u)).toBe('none')
    expect(access.mayAdministerAgent('private-bot', ADMIN)).toBe(true)
    expect(access.mayAdministerAgent('private-bot', OWNER)).toBe(true)
    expect(access.mayAdministerAgent('private-bot', MANAGER)).toBe(false)
  })

  it('an unknown user is none', () => {
    setFlag('1')
    expect(access.agentLevel('team-bot', 999)).toBe('none')
  })

  it('a missing meta row is created lazily by the seed rule', () => {
    setFlag('1')
    say(STRANGER, 'fresh', 2)
    expect(access.agentLevel('fresh', STRANGER)).toBe('owner')
    expect(access.agentLevel('fresh', OWNER)).toBe('none')
    expect(getDb().prepare("SELECT visibility, owner_user_id FROM agent_chat_bot_meta WHERE slug = 'fresh'").get()).toEqual({ visibility: 'private', owner_user_id: STRANGER })
  })

  it('levelAtLeast orders none < viewer < member < manager < owner', () => {
    expect(access.levelAtLeast('manager', 'member')).toBe(true)
    expect(access.levelAtLeast('viewer', 'member')).toBe(false)
    expect(access.levelAtLeast('none', 'viewer')).toBe(false)
    expect(access.levelAtLeast('owner', 'manager')).toBe(true)
  })
})

describe('ownership writes', () => {
  const SLUG = 'writes-bot'
  beforeAll(() => {
    grantBotWorkspace(SLUG, WS, 'test')
    getDb().prepare("INSERT INTO agent_chat_bot_meta (slug, visibility, owner_user_id) VALUES (?, 'private', ?)").run(SLUG, OWNER)
  })

  it('a Private agent refuses members; promote, add, change level, remove, demote are audited', () => {
    setFlag('1')
    expect(() => access.upsertAgentMember(SLUG, MEMBER, 'member', OWNER)).toThrow(/Private agent has no members/)
    access.setAgentVisibility(SLUG, 'team', OWNER)
    expect(() => access.upsertAgentMember(SLUG, OWNER, 'manager', OWNER)).toThrow(/owner is not a member/)
    expect(() => access.upsertAgentMember(SLUG, MEMBER, 'owner' as never, OWNER)).toThrow(/level must be/)
    access.upsertAgentMember(SLUG, MEMBER, 'member', OWNER)
    access.upsertAgentMember(SLUG, MEMBER, 'manager', OWNER)
    access.upsertAgentMember(SLUG, VIEWER, 'viewer', OWNER, { can_approve: false })
    expect(access.agentLevel(SLUG, MEMBER)).toBe('manager')
    expect(access.listAgentMembers(SLUG).find(m => m.user_id === VIEWER)?.can_approve).toBe(false)
    expect(access.removeAgentMember(SLUG, VIEWER, OWNER)).toBe(true)
    expect(access.removeAgentMember(SLUG, VIEWER, OWNER)).toBe(false)
    expect(access.agentLevel(SLUG, VIEWER)).toBe('none')
    access.setAgentVisibility(SLUG, 'private', OWNER)
    expect(access.agentLevel(SLUG, MEMBER)).toBe('none')
    expect(access.listAgentMembers(SLUG)).toEqual([])
    expect(audit(SLUG).map(a => a.event)).toEqual([
      'visibility_changed', 'member_added', 'level_changed', 'member_added', 'member_removed', 'visibility_changed',
    ])
    expect(audit(SLUG).every(a => a.actor_user_id === OWNER)).toBe(true)
  })

  it('re-promoting does not bring removed members back; transfer moves the owner and drops their member row', () => {
    setFlag('1')
    access.setAgentVisibility(SLUG, 'team', OWNER)
    expect(access.agentLevel(SLUG, MEMBER)).toBe('none')
    access.upsertAgentMember(SLUG, MANAGER, 'manager', OWNER)
    access.transferAgentOwner(SLUG, MANAGER, ADMIN)
    expect(access.agentLevel(SLUG, MANAGER)).toBe('owner')
    expect(access.agentLevel(SLUG, OWNER)).toBe('none')
    expect(access.listAgentMembers(SLUG).map(m => m.user_id)).toEqual([])
    expect(audit(SLUG).at(-1)?.event).toBe('owner_transferred')
  })

  it('recordAgentAudit stores names and ids only, as JSON', () => {
    const id = access.recordAgentAudit({ slug: SLUG, event: 'tool_used', actor_kind: 'agent', detail: { tool: 'search' } })
    const row = getDb().prepare('SELECT actor_kind, event, detail FROM agent_audit_log WHERE id = ?').get(id)
    expect(row).toEqual({ actor_kind: 'agent', event: 'tool_used', detail: '{"tool":"search"}' })
  })
})
