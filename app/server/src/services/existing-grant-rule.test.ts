/**
 * obj 904834 (decision #2164, option A) — bots do not ask the person for a
 * GitHub or access grant that already exists.
 *
 *  - The rule text is in every built bot prompt: the chat ground rules
 *    (`systemPromptFor`: chat turns and bot-to-bot wakes), the card-wake prompt
 *    (the same ground rules plus `cardWakeRules`) and the High Agency wake brief.
 *    The card worker's brief is covered in existing-grant-rule.worker-prompt.test.ts.
 *  - The raise gate: a card's ask for GitHub access or a named secret it already
 *    has is NOT put in front of the person (asked: false, with a note); a grant
 *    that is really missing, broken, or wider than what was given still is.
 *  - Nothing here writes a grant, a connector rule, a secret or a setting.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import type { Objective } from '@operationkit/shared'
import type { ChatAgent } from './agent-chat/agent-defs.js'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-existing-grant-904834-'))
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'test-secret-existing-grant-904834-xxxx'
process.env.TRANSCRIPT_DIR = TMP
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 7).toString('base64')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64')
process.env.CC_REDACT_ENV_FILES = ''
// The raise gate is off for the rest of the suite (vitest.setup.ts); on here.
process.env.CC_DECISION_RULES_ENABLED = '1'

const { initDb, getDb } = await import('../db/index.js')
const githubTokens = await import('./user-github-tokens.js')
const { setAccess } = await import('../connectors/access.js')
const { setSecret } = await import('./secrets-store.js')
const { raiseDecision } = await import('./decisions.js')
const { planRaise } = await import('./decision-raise-policy.js')
// Importing this module registers the production grant checker.
const pf = await import('./card-access-preflight.js')
const { systemPromptFor } = await import('./agent-chat/engine.js')
const { cardWakeRules } = await import('./agent-chat/card-wakes.js')
const { buildHighAgencyBrief } = await import('./agent-chat/high-agency.js')
const { stopForOwnerRules } = await import('./decision-prompt.js')
const { EXISTING_GRANT_RULE_LINES, EXISTING_GRANT_RULE_TEXT } = await import('../lib/existing-grant-rule.js')

const OWNER = 21
const PAT = 'github_pat_11GRANT_ownerSecret_0000000000000'
const SECRET_VALUE = 'acme_value_never_echoed_904834x'
const WS = 'ws-grant'
const REPO = 'Acme/App'

function addCard(over: Record<string, unknown> = {}): number {
  const row = { title: 'card', status: 'working', workspace: WS, project: 'app', create_pr: 1, created_by: OWNER, agent_context: 'general', ...over }
  const cols = Object.keys(row)
  return Number(getDb().prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...cols.map(c => (row as Record<string, unknown>)[c])).lastInsertRowid)
}

const options = [
  { key: 'A', label: 'Connect it', pros: ['The card can go on'], cons: ['One click for you'], next: 'I restart the card once it is connected.' },
  { key: 'B', label: 'Leave it', pros: ['Nothing changes'], cons: ['The card stays stuck'], next: 'I park the card.' },
]
const briefing = (question: string, context: string) => ({ context, question, options, recommended: 'A', recommended_why: 'The card cannot finish without it.' })

const githubAsk = (id: number) => briefing(
  `Can you grant GitHub access so card #${id} can push?`,
  `Card #${id} cannot push its branch. The GitHub connection is missing for this workspace.`,
)
const secretAsk = (id: number, name: string) => briefing(
  `Can you add the secret ${name} so card #${id} can call the vendor?`,
  `Card #${id} cannot see ${name} in its session, so the vendor call is blocked.`,
)

/** Raises as a card worker; a refused raise fails the test here, so callers read the stored result. */
function raise(id: number, b: ReturnType<typeof briefing>) {
  const r = raiseDecision(getDb(), { objective_id: id, workspace: WS, source: 'worker', briefing: b })
  if (!r.ok) throw new Error(`raise refused: ${r.errors.join('; ')}`)
  return r
}
const openDecisions = () => getDb().prepare("SELECT id FROM decisions WHERE state = 'open' ORDER BY id").all() as { id: number }[]
const cardRow = (id: number) => getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Objective

/** Every row a grant, connector rule, secret or setting lives in, as text. */
function accessSnapshot(): string {
  const db = getDb()
  // A table that is created on first read is the same as an empty one.
  const all = (sql: string) => { try { return db.prepare(sql).all() } catch { return [] } }
  return JSON.stringify({
    connector_access: all('SELECT * FROM connector_access ORDER BY 1, 2'),
    github: all('SELECT user_id, github_login, token_type FROM user_github_tokens ORDER BY user_id'),
    secrets: all('SELECT key, scope_type, workspace, user_id, version FROM secrets ORDER BY key, scope_type, workspace, user_id'),
    allowlist: all('SELECT * FROM secret_env_allowlist ORDER BY 1, 2, 3'),
    grants: all('SELECT * FROM delegation_grants ORDER BY id'),
    settings: all('SELECT key, value FROM settings ORDER BY key'),
  })
}

beforeAll(() => { initDb() })
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }) })

beforeEach(() => {
  const db = getDb()
  db.exec('DELETE FROM objectives; DELETE FROM user_github_tokens; DELETE FROM users; DELETE FROM workspace_repos; DELETE FROM decisions; DELETE FROM secrets;')
  try { db.exec('DELETE FROM connector_access') } catch { /* lazy table */ }
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, 'owner', 'x', 'admin')").run(OWNER)
  db.prepare('INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)').run(WS, WS)
  db.prepare("INSERT INTO workspace_repos (workspace, name, github) VALUES (?, 'app', ?)").run(WS, REPO)
  githubTokens.upsert(OWNER, { rawToken: PAT, login: 'owner-gh', githubUserId: 1, email: '1+owner-gh@users.noreply.github.com', scopes: null, tokenType: 'pat_fine' })
})

describe('the rule text is in each built prompt', () => {
  const agent: ChatAgent = {
    slug: 'operation-kit-dev', name: 'Operation Kit Dev', description: 'Runs the product.', avatar: 'OK', colour: 'blue',
    system_prompt: 'You own quality.', knowledge_folders: [], tools: [], model: null, provider: null, schedules: [],
    version: null, author: null, how_to_use: '', example_prompts: [], source: 'file', file: 'agents/operation-kit-dev/agent.md',
  }
  const now = new Date('2026-12-20T10:00:00Z')

  it('says what the card asked for', () => {
    expect(EXISTING_GRANT_RULE_TEXT).toMatch(/Before you ask the person for GitHub access, a connector, a grant, a switch or a secret, check the live state first/)
    expect(EXISTING_GRANT_RULE_TEXT).toMatch(/saved answers/)
    expect(EXISTING_GRANT_RULE_TEXT).toMatch(/If it already exists: do not ask\. Carry on, and post one line saying what you found\./)
    expect(EXISTING_GRANT_RULE_TEXT).toMatch(/ask once for the whole workspace, not once per card/)
    expect(EXISTING_GRANT_RULE_TEXT).toMatch(/look for an open decision about the same grant and add to it/)
    expect(EXISTING_GRANT_RULE_TEXT).toMatch(/WIDENS access still goes to the person as a decision: a new repo, a new mailbox, a new secret, a new connector, a new workspace, or a wider scope than was given/)
    expect(EXISTING_GRANT_RULE_TEXT).toMatch(/You never grant yourself anything\./)
  })

  it('chat ground rules (chat turns and bot-to-bot wakes)', () => {
    const sys = systemPromptFor(agent, { username: 'operator', now, connectors: [], workspace: WS, userId: OWNER })
    expect(sys).toContain('Ground rules for this chat (set by the platform')
    for (const line of EXISTING_GRANT_RULE_LINES) {
      expect(sys).toContain(line)
      expect(sys.split(line)).toHaveLength(2)
    }
    // It sits inside the platform ground rules, after the bot's own instructions.
    expect(sys.indexOf(EXISTING_GRANT_RULE_LINES[0])).toBeGreaterThan(sys.indexOf('Ground rules for this chat'))
  })

  it('card wakes, in both tool scopes: the same ground rules plus the wake rules', () => {
    for (const toolScope of ['chat', 'own_cards'] as const) {
      // Exactly how card-wakes.ts builds the wake turn's system prompt.
      const sys = systemPromptFor(agent, { username: 'operator', now, connectors: [], workspace: WS, userId: OWNER })
        + '\n' + cardWakeRules({ person: 'operator', workspace: WS, cardId: 12, botSlug: agent.slug, toolScope })
      expect(sys).toMatch(/This turn is a CARD WAKE/)
      for (const line of EXISTING_GRANT_RULE_LINES) expect(sys).toContain(line)
    }
  })

  it('the High Agency wake brief', () => {
    const brief = buildHighAgencyBrief(agent, { level: 4, workspace: WS, allow_cards: true, allow_workflows: false }, 'Operator')
    for (const line of EXISTING_GRANT_RULE_LINES) expect(brief).toContain(line)
  })

  it('the stopping-for-the-owner rules a card worker and a wake both get', () => {
    for (const how of ['api', 'disposition'] as const) {
      const rules = stopForOwnerRules('Operator', how)
      for (const line of EXISTING_GRANT_RULE_LINES) expect(rules).toContain(line)
    }
  })
})

describe('the raise gate: a grant that already exists is not asked for', () => {
  it('GitHub the card already has: not asked, with a note; nothing is stored open', () => {
    const id = addCard()
    const before = accessSnapshot()
    const r = raise(id, githubAsk(id))
    expect(r.ok).toBe(true)
    expect(r.policy).toMatchObject({ action: 'not_a_person_call', chosen: null })
    expect(r.policy?.text).toMatch(/^Not asked: this access already exists\./)
    expect(r.policy?.text).toContain(`GitHub for ${REPO} is already available to this card`)
    expect(r.policy?.text).toMatch(/ask the person only for something that widens access/)
    expect(r.policy?.text).not.toContain(PAT)
    expect(openDecisions()).toHaveLength(0)
    expect(r.decision.state).toBe('withdrawn')
    // The check only reads.
    expect(accessSnapshot()).toBe(before)
  })

  it('GitHub that is really missing: the decision goes through', () => {
    // The owner's "Who can use it" rule leaves out the agent the card runs as.
    setAccess('github', OWNER, { agents: ['someone-else'], workspaces: null, allow_delegated: false })
    const id = addCard()
    const r = raise(id, githubAsk(id))
    expect(r.ok).toBe(true)
    expect(r.policy).toBeUndefined()
    expect(openDecisions().map(d => d.id)).toEqual([r.decision.id])
  })

  it('no GitHub connection at all: the decision goes through', () => {
    getDb().exec('DELETE FROM user_github_tokens')
    const id = addCard()
    const r = raise(id, githubAsk(id))
    expect(r.policy).toBeUndefined()
    expect(openDecisions()).toHaveLength(1)
  })

  it('a secret the card already holds: not asked, with a note that never carries the value', () => {
    setSecret({ scope: { scopeType: 'workspace', workspace: WS }, key: 'ACME_API_KEY', value: SECRET_VALUE, actorUserId: OWNER })
    const id = addCard()
    expect(pf.cardHoldsSecret(cardRow(id))('ACME_API_KEY')).toBe(true)
    const before = accessSnapshot()
    const r = raise(id, secretAsk(id, 'ACME_API_KEY'))
    expect(r.policy).toMatchObject({ action: 'not_a_person_call' })
    expect(r.policy?.text).toContain('The secret ACME_API_KEY is already saved')
    expect(JSON.stringify(r)).not.toContain(SECRET_VALUE)
    expect(openDecisions()).toHaveLength(0)
    expect(accessSnapshot()).toBe(before)
  })

  it('a secret that is not saved: the decision goes through', () => {
    const id = addCard()
    const r = raise(id, secretAsk(id, 'ACME_API_KEY'))
    expect(r.policy).toBeUndefined()
    expect(openDecisions()).toHaveLength(1)
  })

  it('anything that widens access still reaches the person', () => {
    const id = addCard()
    // Another repo than the card's own.
    let r = raise(id, briefing(`Can you grant GitHub access to Acme/Other so card #${id} can push?`, `Card #${id} cannot push to Acme/Other: it is not linked to this workspace.`))
    expect(r.policy).toBeUndefined()
    getDb().exec('DELETE FROM decisions')
    // Merge rights are a wider grant, never "missing access".
    r = raise(id, briefing('Should Dev get a GitHub merge grant in this workspace?', 'Dev cannot merge its own pull requests without a merge grant.'))
    expect(r.policy?.text ?? '').not.toMatch(/already exists/)
    getDb().exec('DELETE FROM decisions')
    // A wider scope than was given.
    r = raise(id, briefing('Can you reconnect GitHub with the workflow scope?', `Card #${id} cannot push: the GitHub token is missing the workflow scope.`))
    expect(r.policy?.text ?? '').not.toMatch(/already exists/)
  })

  it('a grant reported as broken (expired, refused) is not settled as "already exists"', () => {
    const id = addCard()
    const r = raise(id, briefing('Can you connect GitHub again so the card can push?', `Card #${id} cannot push: GitHub answers 401 bad credentials, the connection looks expired.`))
    expect(r.policy?.text ?? '').not.toMatch(/already exists/)
  })

  it('an ask with an inline secret form, or a money ask, is never settled by the check', () => {
    const id = addCard()
    const input = { objectiveId: id, loopId: null, workspace: WS, agentSlug: null }
    const always = () => 'It is there.'
    expect(planRaise(getDb(), { ...input, briefing: githubAsk(id) }, { grantExists: always })).toMatchObject({ action: 'not_a_person_call' })
    expect(planRaise(getDb(), { ...input, briefing: githubAsk(id), secretRequest: true }, { grantExists: always }).action).toBe('raise')
    const money = briefing('Can you grant GitHub access and pay $40 a month for the extra seat?', `Card #${id} cannot push; the GitHub connection is missing and a new seat costs $40 a month.`)
    expect(planRaise(getDb(), { ...input, briefing: money }, { grantExists: always }).action).toBe('raise')
    // No card: a chat bot's ask is outside this check.
    expect(planRaise(getDb(), { ...input, objectiveId: null, briefing: githubAsk(id) }, { grantExists: always }).action).toBe('raise')
    // A checker that throws or cannot tell never blocks an ask.
    expect(planRaise(getDb(), { ...input, briefing: githubAsk(id) }, { grantExists: () => { throw new Error('boom') } }).action).toBe('raise')
    expect(planRaise(getDb(), { ...input, briefing: githubAsk(id) }, { grantExists: () => null }).action).toBe('raise')
    // The cleanup pass over existing rows is untouched.
    expect(planRaise(getDb(), { ...input, briefing: githubAsk(id) }, { grantExists: always, excludeId: 999 }).action).toBe('raise')
  })
})
