/**
 * Stale secret requests clear themselves (obj 902836, follow-up from Needs you >
 * Blocked work).
 *
 * `objectives.needs_secret` is cleared by `fulfilSecret` only for the ONE card the
 * value was typed on. A secret saved any other way (Settings → Secrets, another
 * card's form, a chat form, a policy change that lets the bot hold it) left every
 * other pending request in place, so cards whose work had finished still showed
 * "Needs secret" in Blocked work. This sweep drops a pending entry when:
 *   - the card is done / cancelled (nobody waits on it), or
 *   - this card's session would now hold the name (`cardHoldsSecret`: the spawn's
 *     buckets + key filter), or, for a login form, every required field name.
 * A name that is saved but not allowed for this agent is NOT cleared: that is a
 * policy gap (one `secret_policy` decision), not a satisfied request.
 *
 * Runs right after any secret save (`onSecretSaved`), once at boot and on the
 * card-access tick. Clearing never restarts a card. Names only, never a value.
 *
 * obj 902882: the same pass also closes bot chat forms (`agent_chat_secret_requests`,
 * status `pending`) whose name that bot can now use in that workspace for that
 * person: the bot's secret switch is on there AND a card of that bot for that
 * person would hold the name (the same `cardHoldsSecret` rule). Such a row goes to
 * status `available`, with one `secret_access_log` line by name. A near name
 * (alias) never counts: only the exact name (or every required login field).
 */
import type Database from 'better-sqlite3'
import type { NeedsSecretItem, Objective } from '@operationkit/shared'
import { secretEntryStoreName } from '@operationkit/shared'
import { parseNeedsSecret } from './objectives-helpers.js'
import { saveNeedsSecret } from './secret-requests.js'
import { cardHoldsSecret } from './card-access-preflight.js'
import { logActivity } from './activity-log.js'
import { logAccess } from './secrets-store.js'
import { botSecretsSwitch } from './agent-chat/bot-secret-access.js'

const FINISHED = new Set(['done', 'cancelled'])
/** Cards with a pending request looked at per pass (the list is normally tiny). */
export const SWEEP_LIMIT = 500

export interface SweepDeps {
  /** Does THIS card's session hold NAME? Defaults to `cardHoldsSecret`. */
  holds?: (o: Objective) => (name: string) => boolean
  /** Only cards in this workspace (save-time sweep of a workspace secret). */
  workspace?: string | null
  /** Bot chat forms: can the bot use NAME? Defaults to `chatBotHoldsSecret`. */
  chatHolds?: ChatSweepDeps['holds']
}

export interface SweepResult {
  /** card id → the names cleared on it */
  cleared: Array<{ objective_id: number; names: string[]; why: 'finished' | 'available' }>
  /** obj 902882: bot chat forms closed because the bot can already use the name. */
  chat: ChatSweepResult['resolved']
}

/** Is the request answered by what the session holds now? */
export function requestSatisfied(item: NeedsSecretItem, holds: (name: string) => boolean): boolean {
  if (holds(item.name)) return true
  const kind = item.kind ?? 'token'
  if (kind === 'token' || !item.fields?.length) return false
  const required = item.fields.filter(f => !f.optional)
  if (!required.length) return false
  return required.every(f => holds(secretEntryStoreName(item.name, kind, f.key)))
}

/** One pass. Never throws. */
export function sweepSatisfiedSecretRequests(db: Database.Database, deps: SweepDeps = {}): SweepResult {
  const out: SweepResult = { cleared: [], chat: [] }
  try {
    out.chat = sweepChatSecretRequests(db, { workspace: deps.workspace ?? null, ...(deps.chatHolds ? { holds: deps.chatHolds } : {}) }).resolved
  } catch { /* the chat pass never blocks the card pass */ }
  let rows: Objective[] = []
  try {
    rows = db
      .prepare(
        `SELECT * FROM objectives
          WHERE needs_secret IS NOT NULL AND needs_secret != '' AND needs_secret != '[]'
            AND deleted_at IS NULL ${deps.workspace ? 'AND workspace = ?' : ''}
          ORDER BY id LIMIT ${SWEEP_LIMIT}`,
      )
      .all(...(deps.workspace ? [deps.workspace] : [])) as Objective[]
  } catch {
    return out
  }
  const holdsFor = deps.holds ?? cardHoldsSecret
  for (const o of rows) {
    try {
      const items = parseNeedsSecret((o as unknown as { needs_secret: unknown }).needs_secret)
      if (!items.length) continue
      let keep: NeedsSecretItem[]
      let why: 'finished' | 'available'
      if (FINISHED.has(String(o.status))) {
        keep = []
        why = 'finished'
      } else {
        let holds: (name: string) => boolean
        try { holds = holdsFor(o) } catch { continue }
        keep = items.filter(i => !requestSatisfied(i, holds))
        why = 'available'
      }
      if (keep.length === items.length) continue
      const names = items.filter(i => !keep.includes(i)).map(i => i.name)
      saveNeedsSecret(o.id, keep)
      out.cleared.push({ objective_id: o.id, names, why })
      logActivity({
        project: o.project || 'operationkit',
        workspace: o.workspace ?? undefined,
        objective_id: o.id,
        event_type: 'milestone',
        title: why === 'finished'
          ? `Secret request ${names.join(', ')} closed: the card is ${o.status}`
          : `Secret request ${names.join(', ')} cleared: already saved and available to this card`,
        metadata: { kind: 'secret_request_cleared', secret_names: names, why },
      })
    } catch (err) {
      console.warn(`[secret-request-sweep] card ${o.id}:`, (err as Error).message.slice(0, 200))
    }
  }
  return out
}

// ── bot chat forms (obj 902882) ─────────────────────────────────────────────

export interface ChatSweepDeps {
  /** Can bot `slug` use NAME in `workspace` for person `userId`? Defaults to the switch + `cardHoldsSecret`. */
  holds?: (slug: string, workspace: string, userId: number) => (name: string) => boolean
  workspace?: string | null
}

export interface ChatSweepResult {
  resolved: Array<{ id: number; agent_slug: string; workspace: string; name: string }>
}

/** The bot can use names in `workspace` for `userId` exactly when a card of that bot for that person would hold them. */
export function chatBotHoldsSecret(slug: string, workspace: string, userId: number): (name: string) => boolean {
  if (!botSecretsSwitch(slug, workspace).enabled) return () => false
  const card = { id: 0, title: '', status: 'working', agent_context: slug, workspace, assigned_user_id: userId, created_by: userId } as unknown as Objective
  return cardHoldsSecret(card)
}

interface ChatRow { id: number; user_id: number; agent_slug: string; workspace: string; name: string; kind: string; fields_json: string }

/** One pass over pending bot chat forms. Never throws. */
export function sweepChatSecretRequests(db: Database.Database, deps: ChatSweepDeps = {}): ChatSweepResult {
  const out: ChatSweepResult = { resolved: [] }
  let rows: ChatRow[] = []
  try {
    rows = db
      .prepare(
        `SELECT id, user_id, agent_slug, workspace, name, kind, fields_json FROM agent_chat_secret_requests
          WHERE status = 'pending' AND origin = 'bot' AND workspace != '' ${deps.workspace ? 'AND workspace = ?' : ''}
          ORDER BY id LIMIT ${SWEEP_LIMIT}`,
      )
      .all(...(deps.workspace ? [deps.workspace] : [])) as ChatRow[]
  } catch {
    return out // no table yet
  }
  const holdsFor = deps.holds ?? chatBotHoldsSecret
  const cache = new Map<string, (name: string) => boolean>()
  for (const r of rows) {
    try {
      const k = `${r.agent_slug}|${r.workspace}|${r.user_id}`
      let holds = cache.get(k)
      if (!holds) {
        try { holds = holdsFor(r.agent_slug, r.workspace, r.user_id) } catch { holds = () => false }
        cache.set(k, holds)
      }
      let fields: NeedsSecretItem['fields'] = []
      try { fields = JSON.parse(r.fields_json || '[]') } catch { fields = [] }
      const item = { name: r.name, kind: r.kind, fields } as NeedsSecretItem
      const safe = holds
      if (!requestSatisfied(item, n => { try { return safe(n) } catch { return false } })) continue
      const changed = db
        .prepare(`UPDATE agent_chat_secret_requests SET status = 'available', resolved_at = datetime('now') WHERE id = ? AND status = 'pending'`)
        .run(r.id).changes
      if (changed === 0) continue
      out.resolved.push({ id: r.id, agent_slug: r.agent_slug, workspace: r.workspace, name: r.name })
      logAccess(null, 'bot_access', `bot:${r.agent_slug}@${r.workspace}`, r.name, {
        source: 'server',
        detail: `chat secret request #${r.id} closed: ${r.name} is already saved and ${r.agent_slug} can use it`,
      })
    } catch (err) {
      console.warn(`[secret-request-sweep] chat request ${r.id}:`, (err as Error).message.slice(0, 200))
    }
  }
  return out
}
