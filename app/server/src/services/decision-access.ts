/**
 * Access a decision option needs, worked out for ONE card (obj 902654).
 *
 * The owner picked "Add Gmail read access, then re-run" on card #902643 and was
 * told "once read access is on the card, I re-run the sweep", with no hint of
 * where or how. Here:
 *
 *   - `needStateForCard` reads the card owner's OWN connection (never anyone
 *     else's) and says what the one next click is: ready / grant (connected,
 *     only this card's bot or workspace is missing from "Who can use it") /
 *     connect / add_permission (Google: one extra, narrow scope) / blocked
 *     (something only Settings can change, with the path);
 *   - `grantNeedForCard` is the one-click grant: it adds exactly this card's
 *     bot and workspace to the owner's existing "Who can use it" lists. It never
 *     widens a list that is already "everyone", never flips "work assigned by
 *     others", and never touches another person's connection;
 *   - a choice whose access is not there yet is recorded as `waiting_access`
 *     and kept in `decision_access_waits`; `settleAccessWaits` (poller backstop
 *     + every grant / connect callback) applies it through the normal
 *     `applyDecision` path the moment every need is ready, so the card resumes
 *     by itself. A card-level Google request (the broker's banner) resumes the
 *     same way once it was connected from the Needs access list.
 *
 * No credential is read, stored or returned here: only connection summaries
 * (connected or not, which scopes) and the owner's access-rule lists.
 */
import { connectorBlockLine } from '@operationkit/shared'
import type Database from 'better-sqlite3'
import {
  accessNeedsPhrase,
  connectorAccessSettingsPath,
  isSettingsDeadEnd,
  allReady,
  optionAccessNeeds,
  optionFor,
  type AccessNeed,
  type AccessNeedActions,
  type AccessNeedView,
  type AccessReassignOption,
  type DecisionAccessView,
  type DecisionView,
  type GoogleAccessArea,
  type Objective,
} from '@operationkit/shared'
import { canUseConnectorCredential } from './connector-guard.js'
import { getAccess, setAccess } from '../connectors/access.js'
import { getConnector } from '../connectors/registry.js'
import {
  CONNECTOR_ID as GOOGLE_CONNECTOR,
  getForUser as getGoogleSummary,
  getOAuthClientById as getGoogleOAuthClientById,
  isGoogleConfigured,
} from './user-google-connections.js'
import { staleGoogleAccessReason } from './google-access-request-sweep.js'
import { SCOPE, scopeLabel } from '../lib/google-tool-catalog.js'
import { isDelegatedCard, resolveActingUserId, safeBotScope, spawnActor } from './session-spawn-env.js'
import { googleModeFor, googleReadAreasFor } from './connector-broker.js'
import { allowBotGoogleRead, draftsOnlyBotName } from './bot-google-read.js'
import { packFor } from './bot-session-scope.js'
import { getAgent, listAssignableAgents } from './agent-registry.js'
import { installedChatBots } from './bots/card-owner.js'
import { checkAgentInWorkspacePool, userOwnsObjective } from './objectives-helpers.js'
import { getDecision, setOutcome } from './decisions.js'
import { getGoogleAccessRequest, clearGoogleAccessRequest, requestSatisfied, type GoogleAccessRequest } from './google-access-requests.js'
import type { MessageSender } from '../lib/message-provenance.js'

// ── Google: which scopes satisfy a need, and which ONE we ask for ──────────

interface ScopeNeed {
  /** Any of these already granted = satisfied (a wider scope counts). */
  any: string[]
  /** What we ask Google for when it is missing: the narrowest that works. */
  request: string[]
}

const GOOGLE_SCOPE_NEEDS: Record<GoogleAccessArea, Record<'read' | 'write', ScopeNeed>> = {
  gmail: {
    read: { any: [SCOPE.mail, SCOPE.gmailModify, SCOPE.gmailReadonly], request: [SCOPE.gmailReadonly] },
    write: { any: [SCOPE.mail, SCOPE.gmailModify, SCOPE.gmailCompose], request: [SCOPE.gmailCompose] },
  },
  calendar: {
    read: { any: [SCOPE.calendar, SCOPE.calendarReadonly, SCOPE.calendarEvents], request: [SCOPE.calendarReadonly] },
    write: { any: [SCOPE.calendar, SCOPE.calendarEvents], request: [SCOPE.calendarEvents] },
  },
  drive: {
    read: { any: [SCOPE.drive, SCOPE.driveReadonly], request: [SCOPE.driveReadonly] },
    write: { any: [SCOPE.drive], request: [SCOPE.drive] },
  },
  docs: {
    read: { any: [SCOPE.documents, SCOPE.documentsReadonly, SCOPE.drive, SCOPE.driveReadonly], request: [SCOPE.documentsReadonly] },
    write: { any: [SCOPE.documents], request: [SCOPE.documents] },
  },
  sheets: {
    read: { any: [SCOPE.spreadsheets, SCOPE.spreadsheetsReadonly, SCOPE.drive, SCOPE.driveReadonly], request: [SCOPE.spreadsheetsReadonly] },
    write: { any: [SCOPE.spreadsheets], request: [SCOPE.spreadsheets] },
  },
  slides: {
    read: { any: [SCOPE.presentations, SCOPE.presentationsReadonly, SCOPE.drive, SCOPE.driveReadonly], request: [SCOPE.presentationsReadonly] },
    write: { any: [SCOPE.presentations], request: [SCOPE.presentations] },
  },
  forms: {
    read: { any: [SCOPE.formsBody, SCOPE.formsBodyReadonly], request: [SCOPE.formsBodyReadonly] },
    write: { any: [SCOPE.formsBody], request: [SCOPE.formsBody] },
  },
}

/** An internal need may carry the exact scopes a broker refusal named. */
export type CardAccessNeed = AccessNeed & { request_scopes?: string[] }

/** The scopes to ask Google for, for one need (empty = the default full consent). */
export function googleScopesFor(need: CardAccessNeed): string[] {
  if (need.request_scopes?.length) return [...new Set(need.request_scopes)]
  if (!need.area) return []
  return GOOGLE_SCOPE_NEEDS[need.area][need.level].request
}

function googleScopeSatisfied(need: CardAccessNeed, granted: string): boolean {
  const have = new Set(granted.split(/\s+/).filter(Boolean))
  if (need.request_scopes?.length) return need.request_scopes.every(s => have.has(s))
  if (!need.area) return true
  return GOOGLE_SCOPE_NEEDS[need.area][need.level].any.some(s => have.has(s))
}

/** Google area for a scope, for broker requests that name scopes. */
export function areaForScope(scope: string): GoogleAccessArea | undefined {
  const l = scopeLabel(scope)
  const map: Record<string, GoogleAccessArea> = {
    Gmail: 'gmail', Calendar: 'calendar', Drive: 'drive', Docs: 'docs', Sheets: 'sheets', Slides: 'slides', Forms: 'forms', 'Forms responses': 'forms',
  }
  return map[l]
}

// ── State of one need for one card ──────────────────────────────────────────

function ownerOf(objective: Objective): number | null {
  return resolveActingUserId(objective)
}

function userName(db: Database.Database, id: number | null): string | null {
  if (id == null) return null
  try {
    return ((db.prepare('SELECT username FROM users WHERE id = ?').get(id) as { username?: string } | undefined)?.username) ?? null
  } catch {
    return null
  }
}

function view(need: CardAccessNeed, v: Omit<AccessNeedView, keyof AccessNeed>): AccessNeedView {
  const { request_scopes: _rs, ...plain } = need
  return { ...plain, ...v }
}

/**
 * A need no click here can fix. `path` is the Settings page where the grant CAN
 * be made, opened on this connector (obj 905149); null when Settings cannot fix
 * it, and then the banner offers Reassign, Dismiss and Close card instead of a
 * link that goes nowhere.
 */
const blocked = (need: CardAccessNeed, text: string, path: string | null = connectorAccessSettingsPath(need.connector), reason = 'settings'): AccessNeedView =>
  view(need, { state: 'blocked', button: null, text, connect_kind: null, settings_path: path, settings_grantable: path !== null, blocked_reason: reason })

/** The plain name of the agent that works this card (the pack name for a built-in bot). */
export function cardAgentName(objective: Objective): { slug: string; name: string } {
  const scope = safeBotScope(objective)
  const slug = String(scope?.slugs?.[0] ?? objective.agent_context ?? 'general')
  let label: string | undefined
  try { label = getAgent(slug)?.label } catch { label = undefined }
  return { slug, name: packFor(slug)?.name ?? label ?? slug }
}

/**
 * obj 905149: a rule refusal as a blocked need. `bot_scope` is the one the
 * owner cannot fix in Settings: the agent's connector list is a constant in the
 * server's code (`EXAMPLE_BOT_PACKS`), so no "Who can use it" rule can add to it.
 * An agent key that may not use the connector is not a "Who can use it" matter
 * either. Everything else IS changed on the connector's own Settings card.
 */
function ruleBlocked(need: CardAccessNeed, objective: Objective, reason: string): AccessNeedView {
  if (reason === 'bot_scope') {
    return blocked(need, `${cardAgentName(objective).name} cannot be given ${need.label} access from Settings: its list of connected accounts is fixed.`, null, reason)
  }
  if (reason === 'key_connector') return blocked(need, ruleBlockedText(need.label, reason), null, reason)
  return blocked(need, ruleBlockedText(need.label, reason), connectorAccessSettingsPath(need.connector), reason)
}

/**
 * Can the owner's existing connection be opened to this card with ONE grant?
 * Returns the new lists, or null when a grant cannot fix it narrowly.
 */
function narrowGrant(connectorId: string, owner: number, objective: Objective, reason: string): { agents: string[] | null; workspaces: string[] | null } | null {
  const access = getAccess(connectorId, owner)
  const agent = String(objective.agent_context || 'general')
  const scope = safeBotScope(objective)
  const botSlug = scope?.slugs?.[0] ?? agent
  if (reason === 'access_rule') {
    const agents = access.agents === null ? null : [...new Set([...access.agents, agent])]
    const workspaces = access.workspaces === null ? null : [...new Set([...access.workspaces, objective.workspace])]
    return { agents, workspaces }
  }
  if (reason === 'no_grant' && access.agents !== null) {
    // The list must NAME the bot. A list that is "everyone" is never narrowed
    // to one bot here: that would take the connection away from the others.
    return { agents: [...new Set([...access.agents, botSlug])], workspaces: access.workspaces }
  }
  return null
}

function ruleCheck(connectorId: string, owner: number, objective: Objective) {
  return canUseConnectorCredential({
    connectorId,
    ownerUserId: owner,
    actor: spawnActor(objective, owner),
    use: { agent: objective.agent_context, workspace: objective.workspace },
    delegated: isDelegatedCard(objective),
    botScope: safeBotScope(objective),
  })
}

function ruleBlockedText(label: string, reason: string): string {
  switch (reason) {
    case 'delegated_card':
    case 'bot_scope': {
      const line = connectorBlockLine(reason, label)
      return `${line.charAt(0).toUpperCase()}${line.slice(1)}`
    }
    case 'key_connector':
      return `This card was started with an agent key that is not allowed to use ${label}.`
    default:
      return `${label} is limited to other bots or workspaces in the owner's Settings → Integrations ("Who can use it"), and the list cannot be widened with one click here.`
  }
}

/** obj 902662: the card's drafts-only bot is what stops this READ need. */
function botBlocksRead(objective: Objective, need: CardAccessNeed, owner: number): boolean {
  if (need.level !== 'read' || !need.area) return false
  if (googleModeFor(objective) !== 'drafts_only') return false
  return !googleReadAreasFor(objective, owner).includes(need.area)
}

/** Google, before the bot's drafts-only mode is considered: the owner's own connection, rules and scopes. */
async function googleBaseState(db: Database.Database, objective: Objective, need: CardAccessNeed, owner: number): Promise<AccessNeedView> {
  const label = need.label
  if (!isGoogleConfigured()) {
    return blocked(need, 'This server has no Google sign-in app yet. An admin sets it up once in Settings → Integrations → Google Workspace.', '/settings/integrations', 'not_configured')
  }
  let summary = null
  try {
    summary = getGoogleSummary(owner)
  } catch {
    summary = null
  }
  let clientOk = false
  try {
    clientOk = !!summary && getGoogleOAuthClientById(summary.client_id ?? '') !== null
  } catch {
    clientOk = false
  }
  const who = userName(db, owner) ?? 'the card owner'
  if (!summary?.google_email || !clientOk || summary.last_error) {
    return view(need, {
      state: 'connect',
      button: `Connect ${label}`,
      text: `${label} is not connected for ${who}. Sign in with Google once${need.level === 'read' && need.area ? ' (read-only)' : ''}; the card picks it up by itself.`,
      connect_kind: 'oauth',
      settings_path: null,
    })
  }
  const rule = ruleCheck(GOOGLE_CONNECTOR, owner, objective)
  if (!rule.allowed) {
    if (narrowGrant(GOOGLE_CONNECTOR, owner, objective, rule.reason)) {
      return view(need, {
        state: 'grant',
        button: `Grant ${label} access`,
        text: `${summary.google_email} is connected, but this card's bot (${objective.agent_context || 'general'}) in ${objective.workspace} is not on its "Who can use it" list. One click adds exactly them; no new sign-in.`,
        connect_kind: null,
        settings_path: null,
      })
    }
    return ruleBlocked(need, objective, rule.reason)
  }
  if (!googleScopeSatisfied(need, summary.scopes || '')) {
    return view(need, {
      state: 'add_permission',
      button: `Add ${label}${need.level === 'read' && need.area ? ' read' : ''} access`,
      text: `${summary.google_email} is connected but has not given ${label} ${need.level === 'read' ? 'read-only ' : ''}permission yet. Approve that one permission at Google; nothing else changes.`,
      connect_kind: 'oauth',
      settings_path: null,
    })
  }
  return view(need, { state: 'ready', button: null, text: `${label} is connected (${summary.google_email}).`, connect_kind: null, settings_path: null })
}

/**
 * obj 902662: the one-click "Allow <bot> to read <service> (read-only)". Opens
 * exactly the need's ONE service, read-only, to the card's drafts-only bot(s),
 * in the card's workspace, for the card owner's cards. Only the owner (checked
 * here and by the route). Returns the next state (connect / add_permission /
 * grant / ready) so the UI can carry straight on.
 */
export async function allowBotReadForCard(
  db: Database.Database,
  objective: Objective,
  need: CardAccessNeed,
  userId: number,
): Promise<{ ok: true; need: AccessNeedView; slugs: string[] } | { ok: false; error: string; need?: AccessNeedView }> {
  const owner = ownerOf(objective)
  if (owner == null || owner !== userId) return { ok: false, error: 'Only the card owner can allow this bot to read their own account.' }
  if (need.connector !== GOOGLE_CONNECTOR || need.level !== 'read' || !need.area) {
    return { ok: false, error: 'Only reading one Google service can be allowed here.' }
  }
  const current = await needStateForCard(db, objective, need)
  if (current.state !== 'allow_bot_read') {
    if (current.state === 'blocked') return { ok: false, error: current.text, need: current }
    return { ok: true, need: current, slugs: [] }
  }
  const slugs = allowBotGoogleRead(db, {
    scope: safeBotScope(objective),
    workspace: objective.workspace,
    ownerUserId: owner,
    area: need.area,
    grantedBy: userId,
    objectiveId: objective.id,
  })
  return { ok: true, need: await needStateForCard(db, objective, need), slugs }
}

/** The state of one need for one card, from the card owner's own connection. */
export async function needStateForCard(db: Database.Database, objective: Objective, need: CardAccessNeed): Promise<AccessNeedView> {
  const owner = ownerOf(objective)
  if (owner == null) return blocked(need, 'This card has no owner, so there is no account to connect.', null, 'no_owner')
  const label = need.label

  if (need.connector === GOOGLE_CONNECTOR) {
    const base = await googleBaseState(db, objective, need, owner)
    // obj 902662: a drafts-only bot is no longer a dead end. When the option
    // asks to READ one service, the owner can allow exactly that bot to read
    // exactly that service here; whatever step is left (connect, add the read
    // permission, grant) follows right after. A step only Settings can fix
    // stays blocked: allowing the bot would not unblock it.
    if (base.state !== 'blocked' && botBlocksRead(objective, need, owner)) {
      const bot = draftsOnlyBotName(safeBotScope(objective))
      const then = base.state === 'ready' ? '' : ' If Google still has to approve read access, you go there next.'
      return view(need, {
        state: 'allow_bot_read',
        button: `Allow ${bot} to read ${label} (read-only)`,
        text: `${bot} is set to Google drafts only, so it cannot read ${label}. One click lets it read ${label} only (read-only) in ${objective.workspace}, with your own account. Nothing is sent.${then}`,
        connect_kind: null,
        settings_path: null,
      })
    }
    return base
  }

  // Every other connector: the owner's own connection in Settings → Connectors.
  let def
  try {
    def = await getConnector(need.connector)
  } catch {
    def = undefined
  }
  if (!def) return blocked(need, `${label} is not a connector on this install yet.`, null, 'no_connector')
  const avail = def.availability ? def.availability() : { ok: true as const }
  if (!avail.ok) return blocked(need, avail.reason, '/settings/integrations', 'unavailable')
  let state = 'not_connected'
  try {
    state = (await def.status({ userId: owner })).state
  } catch {
    state = 'error'
  }
  if (state !== 'connected') {
    const token = def.connect.kind === 'token'
    return view(need, {
      state: 'connect',
      button: `Connect ${label}`,
      text: token
        ? `${label} is not connected. Paste the key here once (it is stored encrypted and never shown again); the card picks it up by itself.`
        : `${label} is not connected. Sign in once; the card picks it up by itself.`,
      connect_kind: token ? 'token' : 'oauth',
      ...(def.connect.kind === 'token'
        ? { fields: def.connect.fields.map(f => ({ key: f.key, label: f.label, ...(f.placeholder ? { placeholder: f.placeholder } : {}), secret: f.secret })) }
        : {}),
      settings_path: null,
    })
  }
  const rule = ruleCheck(def.id, owner, objective)
  if (!rule.allowed) {
    if (narrowGrant(def.id, owner, objective, rule.reason)) {
      return view(need, {
        state: 'grant',
        button: `Grant ${label} access`,
        text: `${label} is connected, but this card's bot (${objective.agent_context || 'general'}) in ${objective.workspace} is not on its "Who can use it" list. One click adds exactly them; no new sign-in.`,
        connect_kind: null,
        settings_path: null,
      })
    }
    return ruleBlocked(need, objective, rule.reason)
  }
  return view(need, { state: 'ready', button: null, text: `${label} is connected.`, connect_kind: null, settings_path: null })
}

/**
 * The one-click grant: add exactly this card's bot + workspace to the owner's
 * existing lists. Only the owner may do it (checked by the route). Returns the
 * fresh state, or an error sentence when a grant cannot fix it.
 */
export async function grantNeedForCard(db: Database.Database, objective: Objective, need: CardAccessNeed, userId: number): Promise<{ ok: true; need: AccessNeedView } | { ok: false; error: string; need?: AccessNeedView }> {
  const owner = ownerOf(objective)
  if (owner == null || owner !== userId) return { ok: false, error: 'Only the card owner can grant their own connection to it.' }
  const current = await needStateForCard(db, objective, need)
  if (current.state === 'ready') return { ok: true, need: current }
  if (current.state !== 'grant') return { ok: false, error: current.text, need: current }
  const rule = ruleCheck(need.connector, owner, objective)
  if (rule.allowed) return { ok: true, need: current }
  const lists = narrowGrant(need.connector, owner, objective, rule.reason)
  if (!lists) return { ok: false, error: ruleBlockedText(need.label, rule.reason), need: current }
  const before = getAccess(need.connector, owner)
  setAccess(need.connector, owner, { agents: lists.agents, workspaces: lists.workspaces, allow_delegated: before.allow_delegated })
  return { ok: true, need: await needStateForCard(db, objective, need) }
}

// ── A decision's view ───────────────────────────────────────────────────────

function loadObjective(db: Database.Database, id: number | null): Objective | null {
  if (id == null) return null
  return (db.prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Objective | undefined) ?? null
}

/** Every option's needs with their state for this card. Options with no needs are left out. */
export async function decisionAccessView(db: Database.Database, decision: DecisionView, viewerUserId: number | null): Promise<DecisionAccessView> {
  const objective = loadObjective(db, decision.objective_id)
  const owner = objective ? ownerOf(objective) : null
  const options: Record<string, AccessNeedView[]> = {}
  if (objective) {
    for (const opt of decision.briefing.options) {
      const needs = optionAccessNeeds(opt)
      if (!needs.length) continue
      options[opt.key] = await Promise.all(needs.map(n => needStateForCard(db, objective, n)))
    }
  }
  return {
    decision_id: decision.id,
    objective_id: decision.objective_id,
    owner_user_id: owner,
    owner_name: userName(db, owner),
    viewer_is_owner: viewerUserId != null && viewerUserId === owner,
    options,
    waiting: decision.outcome === 'waiting_access' && !!getWait(db, decisionWaitKey(decision.id)),
  }
}

/**
 * The needs of the CHOSEN option that are not ready yet (empty = apply now).
 * A deny, an own answer and a loop-only decision never wait.
 */
export async function unmetNeedsForChoice(db: Database.Database, decision: DecisionView): Promise<AccessNeedView[]> {
  const objective = loadObjective(db, decision.objective_id)
  if (!objective || !decision.chosen) return []
  const opt = optionFor(decision.briefing, decision.chosen)
  if (!opt) return []
  const needs = optionAccessNeeds(opt)
  if (!needs.length) return []
  const states = await Promise.all(needs.map(n => needStateForCard(db, objective, n)))
  return states.filter(s => s.state !== 'ready')
}

/** The outcome line for a choice that waits for access. */
export function waitingAccessText(decision: DecisionView, unmet: AccessNeedView[]): string {
  const opt = decision.chosen ? optionFor(decision.briefing, decision.chosen) : null
  const lead = opt ? `You chose ${opt.key}: ${opt.label}.` : 'Your choice is recorded.'
  const what = accessNeedsPhrase(unmet) || 'the access it needs'
  return `${lead} It needs ${what} first: use the button on this decision (or in Needs you → Needs access). Card #${decision.objective_id} resumes by itself once it is connected.`
}

// ── Waits: a choice (or a card) parked until its access is ready ────────────

const ensured = new WeakSet<Database.Database>()
function waits(db: Database.Database): Database.Database {
  if (!ensured.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS decision_access_waits (
      wait_key     TEXT PRIMARY KEY,
      decision_id  INTEGER,
      objective_id INTEGER NOT NULL,
      user_id      INTEGER,
      sender_json  TEXT,
      needs_json   TEXT NOT NULL DEFAULT '[]',
      state        TEXT NOT NULL DEFAULT 'waiting',
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      settled_at   TEXT
    )`)
    ensured.add(db)
  }
  return db
}

export const decisionWaitKey = (decisionId: number): string => `d:${decisionId}`
export const cardWaitKey = (objectiveId: number): string => `c:${objectiveId}`

export interface AccessWait {
  wait_key: string
  decision_id: number | null
  objective_id: number
  user_id: number | null
  sender: MessageSender | null
  needs: CardAccessNeed[]
  state: 'waiting' | 'resumed' | 'dropped' | 'dismissed'
  created_at: string
}

interface WaitRow {
  wait_key: string
  decision_id: number | null
  objective_id: number
  user_id: number | null
  sender_json: string | null
  needs_json: string
  state: AccessWait['state']
  created_at: string
}

function parseWait(r: WaitRow): AccessWait {
  let sender: MessageSender | null = null
  let needs: CardAccessNeed[] = []
  try { sender = r.sender_json ? (JSON.parse(r.sender_json) as MessageSender) : null } catch { sender = null }
  try { needs = JSON.parse(r.needs_json) as CardAccessNeed[] } catch { needs = [] }
  return { wait_key: r.wait_key, decision_id: r.decision_id, objective_id: r.objective_id, user_id: r.user_id, sender, needs, state: r.state, created_at: r.created_at }
}

export function getWait(db: Database.Database, key: string): AccessWait | null {
  const r = waits(db).prepare("SELECT * FROM decision_access_waits WHERE wait_key = ? AND state = 'waiting'").get(key) as WaitRow | undefined
  return r ? parseWait(r) : null
}

export function recordAccessWait(db: Database.Database, w: { key: string; decisionId: number | null; objectiveId: number; userId: number | null; sender: MessageSender | null; needs: CardAccessNeed[] }): void {
  waits(db)
    .prepare(
      `INSERT INTO decision_access_waits (wait_key, decision_id, objective_id, user_id, sender_json, needs_json, state)
       VALUES (?, ?, ?, ?, ?, ?, 'waiting')
       ON CONFLICT(wait_key) DO UPDATE SET user_id = excluded.user_id, sender_json = excluded.sender_json,
         needs_json = excluded.needs_json, state = 'waiting', settled_at = NULL`,
    )
    .run(w.key, w.decisionId, w.objectiveId, w.userId, w.sender ? JSON.stringify(w.sender) : null, JSON.stringify(w.needs.map(stripView)))
}

function stripView(n: CardAccessNeed | AccessNeedView): CardAccessNeed {
  const { connector, label, area, level } = n
  const rs = (n as CardAccessNeed).request_scopes
  return { connector, label, level, ...(area ? { area } : {}), ...(rs?.length ? { request_scopes: rs } : {}) }
}

function closeWait(db: Database.Database, key: string, state: 'resumed' | 'dropped' | 'dismissed'): void {
  waits(db).prepare("UPDATE decision_access_waits SET state = ?, settled_at = datetime('now') WHERE wait_key = ?").run(state, key)
}

export function listOpenWaits(db: Database.Database): AccessWait[] {
  return (waits(db).prepare("SELECT * FROM decision_access_waits WHERE state = 'waiting' ORDER BY created_at").all() as WaitRow[]).map(parseWait)
}

/** What resumes a card: injected so tests and the route share one path. */
export interface SettleDeps {
  /** Apply a decision that waited (the normal applyDecision path). */
  applyDecision: (db: Database.Database, decision: DecisionView, sender: MessageSender | null, userId: number | null) => { outcome: string; outcome_text: string }
  /** Resume a card whose own Google request was fixed (no decision). */
  resumeCard: (db: Database.Database, objective: Objective, text: string, sender: MessageSender | null) => void
  log?: (line: string) => void
}

const LOCKED = new Set(['done', 'cancelled', 'deleted'])

/**
 * obj 905149: a card that is done, cancelled or deleted no longer waits on
 * anyone. Its Needs access item is never listed (so never counted), and the
 * settle pass closes its wait and clears its own Google request.
 */
export function cardFinished(objective: Pick<Objective, 'status'> & { deleted_at?: string | null }): boolean {
  return LOCKED.has(String(objective.status)) || !!objective.deleted_at
}

/**
 * Apply every wait whose access is now ready. Never throws; returns what it did.
 * Called by the poller (backstop) and right after a grant / connect.
 */
export async function settleAccessWaits(db: Database.Database, deps: SettleDeps, only?: { objectiveId?: number }): Promise<Array<{ key: string; result: string }>> {
  const done: Array<{ key: string; result: string }> = []
  let open: AccessWait[] = []
  try {
    open = listOpenWaits(db).filter(w => only?.objectiveId == null || w.objective_id === only.objectiveId)
  } catch {
    return done
  }
  for (const w of open) {
    try {
      const objective = loadObjective(db, w.objective_id)
      if (!objective || cardFinished(objective)) {
        closeWait(db, w.wait_key, 'dropped')
        done.push({ key: w.wait_key, result: 'dropped: card finished' })
        continue
      }
      if (w.decision_id != null) {
        const decision = getDecision(db, w.decision_id)
        if (!decision || decision.state !== 'decided' || decision.outcome !== 'waiting_access') {
          closeWait(db, w.wait_key, 'dropped')
          done.push({ key: w.wait_key, result: 'dropped: decision changed' })
          continue
        }
        const unmet = await unmetNeedsForChoice(db, decision)
        if (unmet.length) continue
        closeWait(db, w.wait_key, 'resumed')
        const r = deps.applyDecision(db, decision, w.sender, w.user_id)
        deps.log?.(`[decision-access] decision ${decision.id} on card ${objective.id}: access ready, applied (${r.outcome})`)
        done.push({ key: w.wait_key, result: r.outcome })
        continue
      }
      // A card-level wait: the broker's Google request, fixed from Needs access.
      const states = await Promise.all(w.needs.map(n => needStateForCard(db, objective, n)))
      const req = getGoogleAccessRequest(objective.id)
      const reqOpen = req ? !requestSatisfied(req) : false
      if (!allReady(states) || reqOpen) continue
      if (req) clearGoogleAccessRequest(objective.id)
      closeWait(db, w.wait_key, 'resumed')
      const phrase = accessNeedsPhrase(states) || 'The access you asked for'
      deps.resumeCard(db, objective, `${phrase} is connected now. Carry on from where you stopped: retry the step that was refused.`, w.sender)
      deps.log?.(`[decision-access] card ${objective.id}: access ready, resumed`)
      done.push({ key: w.wait_key, result: 'resumed' })
    } catch (err) {
      deps.log?.(`[decision-access] settle ${w.wait_key} failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return done
}

/** Mark a decision as waiting for access (outcome + wait row). */
export function parkChoiceForAccess(db: Database.Database, decision: DecisionView, unmet: AccessNeedView[], p: { userId: number | null; sender: MessageSender | null }): { outcome: 'waiting_access'; outcome_text: string; decision: DecisionView } {
  const text = waitingAccessText(decision, unmet)
  recordAccessWait(db, { key: decisionWaitKey(decision.id), decisionId: decision.id, objectiveId: decision.objective_id as number, userId: p.userId, sender: p.sender, needs: unmet.map(stripView) })
  const updated = setOutcome(db, decision.id, 'waiting_access', text)
  return { outcome: 'waiting_access', outcome_text: text, decision: updated }
}

// ── The Needs access list ───────────────────────────────────────────────────

export interface AccessNeedsItem {
  /** `decision`: a choice that waits; `card`: the card's own Google request (the banner). */
  kind: 'decision' | 'card'
  objective_id: number
  title: string
  workspace: string
  /** L-27 A5: the bot owning this card (raw owner_bot / agent_context), if any. */
  bot?: string | null
  decision_id: number | null
  /** The chosen option, for a decision item. */
  option: { key: string; label: string } | null
  owner_user_id: number | null
  owner_name: string | null
  viewer_is_owner: boolean
  needs: AccessNeedView[]
  since: string
  /** obj 905149: Reassign / Dismiss / Close card, for an item Settings cannot fix. */
  actions: AccessNeedActions
}

/** The needs a broker Google request stands for. */
export function needsFromGoogleRequest(req: GoogleAccessRequest): CardAccessNeed[] {
  if (req.kind === 'add_permission' && req.missing_scopes.length) {
    const byArea = new Map<string, CardAccessNeed>()
    for (const s of req.missing_scopes) {
      const area = areaForScope(s)
      const key = area ?? s
      const prev = byArea.get(key)
      if (prev) prev.request_scopes = [...(prev.request_scopes ?? []), s]
      else byArea.set(key, { connector: GOOGLE_CONNECTOR, label: area ? `Google ${scopeLabel(s)}`.replace('Google Gmail', 'Gmail') : 'Google', ...(area ? { area } : {}), level: /readonly/.test(s) ? 'read' : 'write', request_scopes: [s] })
    }
    return [...byArea.values()]
  }
  return [{ connector: GOOGLE_CONNECTOR, label: 'Google', level: 'read' }]
}

function cardVisible(db: Database.Database, objective: Objective, viewer: { id: number; isAdmin: boolean }): boolean {
  if (viewer.isAdmin) return true
  if (ownerOf(objective) === viewer.id) return true
  try {
    return !!db.prepare('SELECT 1 FROM user_workspaces WHERE user_id = ? AND workspace = ?').get(viewer.id, objective.workspace)
  } catch {
    return false
  }
}

/** obj 905149: who may reassign, dismiss or close: the card's owner (creator, assignee) or an admin. */
export function canActOnAccessNeed(objective: Objective, viewer: { id: number; isAdmin: boolean }): boolean {
  if (viewer.isAdmin) return true
  if (ownerOf(objective) === viewer.id) return true
  try {
    return userOwnsObjective(viewer.id, objective)
  } catch {
    return false
  }
}

function itemActions(objective: Objective, needs: AccessNeedView[], viewer: { id: number; isAdmin: boolean }): AccessNeedActions {
  return { dead_end: needs.some(isSettingsDeadEnd), can_act: canActOnAccessNeed(objective, viewer), agent: cardAgentName(objective) }
}

function cardBot(objective: Objective): string | null {
  return objective.owner_bot || (objective.agent_context && objective.agent_context !== 'general' ? objective.agent_context : null) || null
}

/**
 * Every card waiting on a connection that this person may see: choices parked
 * for access, plus cards whose Google tool was refused for a reason a click
 * fixes. Satisfied ones are settled out by the caller first.
 */
export async function listAccessNeeds(
  db: Database.Database,
  viewer: { id: number; isAdmin: boolean },
  opts: { workspace?: string | null } = {},
): Promise<AccessNeedsItem[]> {
  const ws = opts.workspace && opts.workspace !== 'all' ? opts.workspace : null
  const items: AccessNeedsItem[] = []
  const seenCards = new Set<number>()
  for (const w of listOpenWaits(db)) {
    if (w.decision_id == null) continue
    const objective = loadObjective(db, w.objective_id)
    if (!objective || cardFinished(objective) || !cardVisible(db, objective, viewer)) continue
    if (ws && objective.workspace !== ws) continue
    const decision = getDecision(db, w.decision_id)
    if (!decision || decision.outcome !== 'waiting_access') continue
    const unmet = await unmetNeedsForChoice(db, decision)
    if (!unmet.length) continue
    const opt = decision.chosen ? optionFor(decision.briefing, decision.chosen) : null
    const owner = ownerOf(objective)
    seenCards.add(objective.id)
    items.push({
      kind: 'decision',
      objective_id: objective.id,
      title: objective.title,
      workspace: objective.workspace,
      bot: cardBot(objective) ?? decision.agent_slug ?? null,
      decision_id: decision.id,
      option: opt ? { key: opt.key, label: opt.label } : null,
      owner_user_id: owner,
      owner_name: userName(db, owner),
      viewer_is_owner: owner === viewer.id,
      needs: unmet,
      since: w.created_at,
      actions: itemActions(objective, unmet, viewer),
    })
  }
  let reqs: Array<{ objective_id: number; updated_at: string }> = []
  try {
    reqs = db.prepare('SELECT objective_id, updated_at FROM card_google_access_requests ORDER BY updated_at DESC LIMIT 200').all() as typeof reqs
  } catch {
    reqs = []
  }
  for (const r of reqs) {
    if (seenCards.has(r.objective_id)) continue
    const objective = loadObjective(db, r.objective_id)
    if (!objective || cardFinished(objective) || !cardVisible(db, objective, viewer)) continue
    if (ws && objective.workspace !== ws) continue
    const req = getGoogleAccessRequest(objective.id)
    if (!req || requestSatisfied(req)) continue
    // obj 902883: the card moved on (answered without Google, a later good session or PR).
    if (staleGoogleAccessReason(db, req, { readOnly: true })) continue
    const states = await Promise.all(needsFromGoogleRequest(req).map(n => needStateForCard(db, objective, n)))
    const unmet = states.filter(s => s.state !== 'ready')
    if (!unmet.length) continue
    const owner = ownerOf(objective)
    items.push({
      kind: 'card',
      objective_id: objective.id,
      title: objective.title,
      workspace: objective.workspace,
      bot: cardBot(objective),
      decision_id: null,
      option: null,
      owner_user_id: owner,
      owner_name: userName(db, owner),
      viewer_is_owner: owner === viewer.id,
      needs: unmet,
      since: r.updated_at,
      actions: itemActions(objective, unmet, viewer),
    })
  }
  return items
}

/** Resolve which needs a card-level action is about: a decision's chosen option, or the card's Google request. */
export function needsForCardAction(db: Database.Database, objective: Objective, decisionId: number | null): CardAccessNeed[] {
  if (decisionId != null) {
    const d = getDecision(db, decisionId)
    if (!d || d.objective_id !== objective.id) return []
    const out: CardAccessNeed[] = []
    for (const opt of d.briefing.options) {
      if (d.chosen && opt.key !== d.chosen) continue
      out.push(...optionAccessNeeds(opt))
    }
    return out
  }
  const req = getGoogleAccessRequest(objective.id)
  return req ? needsFromGoogleRequest(req) : []
}

// ── obj 905149: Reassign and Dismiss for an item Settings cannot fix ────────

/** The needs still open on a card's Needs access item (its waiting choice, else its own Google request). */
export async function openNeedsForCard(db: Database.Database, objective: Objective): Promise<{ needs: CardAccessNeed[]; decisionId: number | null }> {
  const wait = listOpenWaits(db).find(w => w.objective_id === objective.id && w.decision_id != null)
  if (wait?.decision_id != null) {
    const d = getDecision(db, wait.decision_id)
    if (d && d.outcome === 'waiting_access') return { needs: needsForCardAction(db, objective, d.id), decisionId: d.id }
  }
  return { needs: needsForCardAction(db, objective, null), decisionId: null }
}

/**
 * Agents this card can be reassigned to so the missing access becomes possible:
 * every assignable agent of the card's workspace (same pool rule as editing the
 * card) for which NONE of the open needs would be blocked. The check is the
 * real one (`needStateForCard`) run against the card as if that agent worked
 * it, so an agent whose own connector list is fixed without the connector is
 * never offered. Read-only: nothing is changed and no access rule is touched.
 */
export async function reassignOptionsForCard(db: Database.Database, objective: Objective): Promise<AccessReassignOption[]> {
  const { needs } = await openNeedsForCard(db, objective)
  if (!needs.length) return []
  const current = String(objective.agent_context || 'general')
  const out: AccessReassignOption[] = []
  // Assignable worker agents, plus this install's chat bots (a bot works cards in
  // the workspaces it was given; the pool rule below decides both).
  const pool = new Map<string, string>()
  try { for (const a of listAssignableAgents()) pool.set(a.slug, a.label || a.slug) } catch { /* no registry */ }
  try { for (const b of installedChatBots()) if (!pool.has(b.slug)) pool.set(b.slug, b.name || b.slug) } catch { /* no bots */ }
  for (const a of [...pool].map(([slug, label]) => ({ slug, label }))) {
    if (a.slug === current) continue
    try {
      if (checkAgentInWorkspacePool(objective.workspace, a.slug, objective.project)) continue
    } catch {
      continue
    }
    const asIf = { ...objective, agent_context: a.slug } as Objective
    const states = await Promise.all(needs.map(n => needStateForCard(db, asIf, n)))
    if (states.some(s => s.state === 'blocked')) continue
    out.push({ slug: a.slug, name: packFor(a.slug)?.name ?? a.label ?? a.slug })
  }
  return out
}

/**
 * Dismiss: withdraw the card's access request. Closes its open waits (a waiting
 * choice is marked withdrawn on the decision so it stops saying "resumes by
 * itself") and clears the card's own Google request. It reads and writes ONLY
 * `decision_access_waits`, `decisions` (outcome text) and
 * `card_google_access_requests`: no connector rule, no secret and no grant is
 * read for writing or changed. Returns what was withdrawn (empty = nothing was open).
 */
export function dismissAccessNeedForCard(db: Database.Database, objective: Objective, by: string): { waits: string[]; decision_ids: number[]; google_request: boolean } {
  const waitsClosed: string[] = []
  const decisionIds: number[] = []
  for (const w of listOpenWaits(db)) {
    if (w.objective_id !== objective.id) continue
    closeWait(db, w.wait_key, 'dismissed')
    waitsClosed.push(w.wait_key)
    if (w.decision_id == null) continue
    const d = getDecision(db, w.decision_id)
    if (d && d.outcome === 'waiting_access') {
      const opt = d.chosen ? optionFor(d.briefing, d.chosen) : null
      setOutcome(db, d.id, 'recorded', `${opt ? `You chose ${opt.key}: ${opt.label}. ` : ''}The access request was withdrawn by ${by}, so the choice was not sent to card #${objective.id}. No connector or secret access was changed.`)
      decisionIds.push(d.id)
    }
  }
  const hadRequest = !!getGoogleAccessRequest(objective.id)
  if (hadRequest) clearGoogleAccessRequest(objective.id)
  return { waits: waitsClosed, decision_ids: decisionIds, google_request: hadRequest }
}

export { loadObjective as loadObjectiveForAccess }
