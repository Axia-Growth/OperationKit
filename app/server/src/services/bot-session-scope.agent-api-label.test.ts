/**
 * obj 905142 — an `owner_bot` label from the agent API never applies an internal
 * chat bot's connector limits to a card run.
 *
 * What happened (2026-12-27, card #905132): an outside agent filed a card
 * through the agent API with owner_bot "Operation Kit Marketing" and
 * agent_context `general`. The label matched the internal chat bot
 * operation-kit-marketing by display name, its pack (connectors: []) scoped the
 * run, and GitHub was refused with `bot_scope`.
 *
 * Real pieces only: the installed chat bot is an agent file on disk, ownership
 * goes through the real `cardOwnerBot()`, cards are real `objectives` rows, and
 * the check is the real GitHub pre-start check (`githubSessionAccess`).
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Objective } from '@operationkit/shared'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-api-label-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-agent-api-label-xxxx'
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 23).toString('base64')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64')
const AGENTS = path.join(TMP, 'agents')
process.env.AGENT_FILES_DIR = AGENTS
process.env.AGENT_CHAT_BUILTINS = '0'
delete process.env.CC_BOT_SESSION_SCOPE
delete process.env.CC_CONNECTOR_ACCESS_DEFAULT_DENY

const { initDb, getDb } = await import('../db/index.js')
const scope = await import('./bot-session-scope.js')
const { githubSessionAccess } = await import('./session-spawn-env.js')
const { cardOwnerBot, clearInstalledChatBotCache } = await import('./bots/card-owner.js')
const gh = await import('./user-github-tokens.js')

const OPERATOR = 1
const WS = 'operationkit'
const MARKETING = 'operation-kit-marketing'
const LABEL = 'Operation Kit Marketing'

function writeBot(slug: string, name: string) {
  fs.mkdirSync(path.join(AGENTS, slug), { recursive: true })
  fs.writeFileSync(path.join(AGENTS, slug, 'agent.yaml'), `name: ${name}\nsystem_prompt: test\n`)
}

/** An agent key with this connector list; returns its id. */
function addKey(label: string, connectors: string[]): number {
  const info = getDb()
    .prepare(`INSERT INTO agent_api_keys (user_id, label, key_hash, last4, scopes, connectors) VALUES (?, ?, ?, 'xxxx', '[]', ?)`)
    .run(OPERATOR, label, `hash-${label}-${Math.random()}`, JSON.stringify(connectors))
  return Number(info.lastInsertRowid)
}

interface Filed {
  agent: string
  origin: string
  owner_bot?: string | null
  keyId?: number | null
  keyLabel?: string | null
  /** The chat slug the server bound the card to (`agent_chat_cards`). */
  chatFiledBy?: string
}

/** Insert a real card row, the way each filing route writes it, and read it back. */
function file(c: Filed): Objective {
  const db = getDb()
  const info = db
    .prepare(
      `INSERT INTO objectives (title, description, agent_context, workspace, created_by, assigned_user_id, type, status, origin, owner_bot, agent_key_id, agent_key_label)
       VALUES ('card', '', ?, ?, ?, ?, 'task', 'queue', ?, ?, ?, ?)`,
    )
    .run(c.agent, WS, OPERATOR, OPERATOR, c.origin, c.owner_bot ?? null, c.keyId ?? null, c.keyLabel ?? null)
  const id = Number(info.lastInsertRowid)
  if (c.chatFiledBy) db.prepare('INSERT INTO agent_chat_cards (objective_id, user_id, agent_slug) VALUES (?, ?, ?)').run(id, OPERATOR, c.chatFiledBy)
  return db.prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Objective
}

beforeAll(() => {
  initDb()
  writeBot(MARKETING, LABEL)
  writeBot('operation-kit-product', 'Operation Kit Product')
  writeBot('example-cto', 'Example CTO')
  clearInstalledChatBotCache()
})
beforeEach(() => {
  const db = getDb()
  db.exec(`DELETE FROM objectives; DELETE FROM agent_chat_cards; DELETE FROM agent_api_keys; DELETE FROM user_github_tokens; DELETE FROM users;
           DELETE FROM settings WHERE key IN ('bot_session_scope_enabled','connector_access_default_deny');`)
  try { db.exec('DELETE FROM connector_access') } catch { /* created lazily */ }
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')`).run(OPERATOR)
  gh.upsert(OPERATOR, { rawToken: 'github_pat_FAKE_TEST_ONLY_0000', login: 'm1keluka', githubUserId: 1, email: '1+m1keluka@users.noreply.github.com', scopes: null, tokenType: 'pat_fine' })
})
afterAll(() => {
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('the collision this card fixes', () => {
  it('the label still resolves to the internal bot for OWNERSHIP (unchanged), which is what used to select the pack', () => {
    const c = file({ agent: 'general', origin: 'agent_api', owner_bot: LABEL, keyId: addKey('Grok', ['owner']), keyLabel: 'Grok' })
    // card-owner.ts is not touched: who owns the card on the board is the same as before.
    expect(cardOwnerBot({ id: c.id, owner_bot: LABEL, agent_context: 'general' }, getDb())?.slugs).toEqual([MARKETING])
  })
})

describe('c1 — agent API card, owner_bot "Operation Kit Marketing", agent_context general', () => {
  it('is scoped as the general agent (no pack) and passes the GitHub pre-start check', () => {
    const c = file({ agent: 'general', origin: 'agent_api', owner_bot: LABEL, keyId: addKey('Grok', ['owner']), keyLabel: 'Grok' })
    // No pack: exactly what a general card with no owner_bot gets.
    expect(scope.sessionBotScope(c)).toBeNull()
    const plain = file({ agent: 'general', origin: 'agent_api', owner_bot: null, keyId: addKey('Grok 2', ['owner']), keyLabel: 'Grok 2' })
    expect(scope.sessionBotScope(plain)).toBeNull()
    const access = githubSessionAccess(c)
    expect(access).toMatchObject({ state: 'connected', login: 'm1keluka' })
    expect((access as { reason?: string }).reason).not.toBe('bot_scope')
    expect(githubSessionAccess(plain)).toEqual(access)
  })
  it('the origin is read from the live row: a caller-built card object that leaves it out gets the same answer', () => {
    const c = file({ agent: 'general', origin: 'agent_api', owner_bot: LABEL, keyId: addKey('Grok', ['owner']), keyLabel: 'Grok' })
    expect(scope.sessionBotScope({ id: c.id, agent_context: 'general', owner_bot: LABEL })).toBeNull()
    expect(scope.sessionBotScope({ id: c.id, agent_context: 'general', owner_bot: LABEL, origin: 'manual' })).toBeNull()
    // The broker's key filter reads the same row: no pack narrowing either.
    expect(scope.agentApiBoundSlugs({ id: c.id, agent_context: 'general', owner_bot: LABEL })).toEqual([])
  })
})

describe('c2 — a card the internal operation-kit-marketing bot really owns keeps its pack', () => {
  it('filed from chat by the bot (worked under its own slug): pack connectors [] and GitHub refused bot_scope', () => {
    const c = file({ agent: MARKETING, origin: 'agent_chat', owner_bot: LABEL, chatFiledBy: MARKETING })
    const s = scope.sessionBotScope(c)!
    expect(s.slugs).toEqual([MARKETING])
    expect([...s.connectors]).toEqual([])
    expect(githubSessionAccess(c)).toMatchObject({ state: 'unavailable', reason: 'bot_scope' })
  })
  it('owned by the bot but worked by general (chat-filed, or a person set owner_bot on the board): still its pack', () => {
    for (const origin of ['agent_chat', 'manual']) {
      const c = file({ agent: 'general', origin, owner_bot: LABEL, chatFiledBy: origin === 'agent_chat' ? MARKETING : undefined })
      expect(scope.sessionBotScope(c)?.slugs, origin).toEqual([MARKETING])
      expect(githubSessionAccess(c), origin).toMatchObject({ state: 'unavailable', reason: 'bot_scope' })
    }
  })
  it('an admin gives an agent API card to the bot (agent_context = its slug): the working bot\'s pack applies', () => {
    const c = file({ agent: MARKETING, origin: 'agent_api', owner_bot: 'Someone Outside', keyId: addKey('Grok', ['owner']), keyLabel: 'Grok' })
    expect(scope.sessionBotScope(c)?.slugs).toEqual([MARKETING])
    expect(githubSessionAccess(c)).toMatchObject({ state: 'unavailable', reason: 'bot_scope' })
  })
  it('an agent API card the server bound to the bot in chat (agent_chat_cards) keeps the pack even when worked by general', () => {
    const c = file({ agent: 'general', origin: 'agent_api', owner_bot: LABEL, keyId: addKey('Grok', ['owner']), keyLabel: 'Grok', chatFiledBy: MARKETING })
    expect(scope.agentApiBoundSlugs(c)).toEqual([MARKETING])
    expect(scope.sessionBotScope(c)?.slugs).toEqual([MARKETING])
    expect(githubSessionAccess(c)).toMatchObject({ state: 'unavailable', reason: 'bot_scope' })
  })
  it('an unreadable card row keeps the old, narrower reading (the label still narrows)', () => {
    // No id, no origin: nothing says "agent API", so owner_bot keeps its meaning.
    expect(scope.sessionBotScope({ agent_context: 'general', owner_bot: LABEL }, { ownerSlugs: () => [MARKETING] })?.slugs).toEqual([MARKETING])
  })
})

describe('c3 — an outside caller cannot widen scope by naming an internal bot', () => {
  const NAMES: Array<[string, string]> = Object.values(scope.EXAMPLE_BOT_PACKS).flatMap(p => [[p.name, p.slug], [p.slug, p.slug]] as Array<[string, string]>)

  it('naming ANY internal bot (by name or slug) gives exactly the scope of the same card with no owner_bot', () => {
    const base = file({ agent: 'general', origin: 'agent_api', owner_bot: null, keyId: addKey('base', ['owner']), keyLabel: 'base' })
    expect(scope.sessionBotScope(base)).toBeNull()
    for (const [label, slug] of NAMES) {
      const c = file({ agent: 'general', origin: 'agent_api', owner_bot: label, keyId: addKey(`k-${label}`, ['owner']), keyLabel: 'k' })
      // Even when the test forces the name match to resolve, no pack is selected.
      expect(scope.sessionBotScope(c, { ownerSlugs: () => [slug] }), label).toBeNull()
      expect(scope.sessionBotScope(c), label).toBeNull()
    }
  })
  it('the API key\'s own connector list is still the ceiling: a key without GitHub is refused whatever bot it names', () => {
    // example-cto and operation-kit-product are the packs that DO list GitHub.
    for (const label of [null, LABEL, 'Example CTO', 'example-cto', 'Operation Kit Product']) {
      const none = file({ agent: 'general', origin: 'agent_api', owner_bot: label, keyId: addKey(`none-${label}`, []), keyLabel: 'none' })
      expect(githubSessionAccess(none), String(label)).toMatchObject({ state: 'unavailable', reason: 'key_connector' })
      const googleOnly = file({ agent: 'general', origin: 'agent_api', owner_bot: label, keyId: addKey(`g-${label}`, ['google-workspace']), keyLabel: 'g' })
      expect(githubSessionAccess(googleOnly), String(label)).toMatchObject({ state: 'unavailable', reason: 'key_connector' })
    }
  })
  it('a revoked or deleted key leaves no connector at all, label or not', () => {
    const keyId = addKey('gone', ['owner'])
    const c = file({ agent: 'general', origin: 'agent_api', owner_bot: 'Example CTO', keyId, keyLabel: 'gone' })
    getDb().prepare(`UPDATE agent_api_keys SET revoked_at = datetime('now') WHERE id = ?`).run(keyId)
    expect(githubSessionAccess(c)).toMatchObject({ state: 'unavailable', reason: 'key_connector' })
  })
  it('the working agent\'s pack is the ceiling: a card worked by a restricted bot stays restricted when it names a wider bot', () => {
    for (const label of ['Example CTO', 'example-cto', 'Operation Kit Product']) {
      const c = file({ agent: MARKETING, origin: 'agent_api', owner_bot: label, keyId: addKey(`w-${label}`, ['owner']), keyLabel: 'w' })
      const s = scope.sessionBotScope(c)!
      expect(s.slugs, label).toEqual([MARKETING])
      expect(s.connectors.has(scope.GITHUB), label).toBe(false)
      expect(githubSessionAccess(c), label).toMatchObject({ state: 'unavailable', reason: 'bot_scope' })
    }
  })
  it('the owner\'s Who can use it rule still applies to the working agent', async () => {
    const { setAccess } = await import('../connectors/access.js')
    const c = file({ agent: 'general', origin: 'agent_api', owner_bot: LABEL, keyId: addKey('Grok', ['owner']), keyLabel: 'Grok' })
    setAccess('github', OPERATOR, { agents: ['cto'], workspaces: null, allow_delegated: false })
    expect(githubSessionAccess(c)).toMatchObject({ state: 'unavailable', reason: 'access_rule' })
  })
})
