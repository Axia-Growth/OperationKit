/**
 * Command a session from Running work (obj 901868).
 *
 * The owner types into one of their own sessions (a card worker / reviewer card,
 * or their own bot chat) from the Running work list, and reads the reply there.
 * This module holds the WALL and the audit; delivery itself is the existing
 * route for that kind (routes/sessions.ts re-dispatches to it), so every guard
 * those routes already have — ownership, the human-terminal lock, the follow-up
 * queue, delegated approvals, pasted-secret capture, the chat's own busy/queue
 * rules — still applies. Nothing here sends anything by itself.
 *
 * THE WALL, in order (first failure wins, every failure is an audit row):
 *   1. a person signed in to the app. An agent API key, a card's
 *      CC_SESSION_TOKEN and a card browser session are refused
 *      (`not_a_person`; `cross_workspace` when the token's own card is in a
 *      different workspace from the target — the confused-deputy case).
 *   2. one named workspace the person is in (an admin: any that exists).
 *   3. the target session exists and belongs to THAT workspace
 *      (`cross_workspace` otherwise — checked against the live row, never the key).
 *   4. the person owns it, or is an install admin (`not_owner`).
 *   5. (command only) the text names no hard stop
 *      (lib/session-command-hard-stops.ts) — `hard_stop`.
 *   6. (command only) the kind has a way in: a terminal / other-machine session
 *      has none yet — `no_command_channel`.
 *
 * Workspace isolation, the credential broker and the jail are untouched: this
 * runs in the server for a signed-in person and never hands a session anything
 * beyond the message text the existing routes already accept.
 */
import type { Database } from 'better-sqlite3'
import { clip } from '@operationkit/shared'
import {
  NO_COMMAND_CHANNEL_NOTE,
  parseSessionKey,
  SESSION_THREAD_ITEMS,
  type SessionCommandRefusal,
  type SessionMessage,
  type SessionThreadItem,
} from '@operationkit/shared'
import { userHasWorkspace } from '../middleware/workspace.js'

export type CommandCaller =
  | { kind: 'person'; id: number; role: string; via: string }
  /** A card's CC_SESSION_TOKEN: pinned to its card's workspace. */
  | { kind: 'card_token'; objectiveId: number; workspace: string | null; via: 'session_token' }
  /** An agent key, a card browser, a bot — anything that is not a person in the app. */
  | { kind: 'other'; userId: number | null; via: string }

export interface CardTarget {
  kind: 'card'
  key: string
  workspace: string
  card: { id: number; workspace: string; origin: string | null; created_by: number | null; assigned_user_id: number | null; status: string }
}
export interface ChatTarget {
  kind: 'chat'
  key: string
  workspace: string
  slug: string
}
export interface ExternalTarget {
  kind: 'external'
  key: string
  workspace: string
  id: number
  user_id: number
}
export type SessionTarget = CardTarget | ChatTarget | ExternalTarget

export interface SessionCommandDeps {
  /** The chat bots installed here. */
  bots: () => Array<{ slug: string }>
  /** The ONE workspace a person's chat with a bot works in ('' = none). */
  chatWorkspace: (userId: number, slug: string) => string
}

export type AccessResult =
  | { ok: true; target: SessionTarget }
  | { ok: false; status: number; code: SessionCommandRefusal; error: string; target: SessionTarget | null }

const refuse = (status: number, code: SessionCommandRefusal, error: string, target: SessionTarget | null = null): AccessResult => ({ ok: false, status, code, error, target })

/** The live row behind a key, whatever workspace it is in. null = no such session. */
export function resolveSessionTarget(db: Database, key: string, viewerId: number, deps: SessionCommandDeps): SessionTarget | null {
  const parsed = parseSessionKey(key)
  if (!parsed) return null
  if (parsed.kind === 'card') {
    const c = db
      .prepare('SELECT id, workspace, origin, created_by, assigned_user_id, status FROM objectives WHERE id = ? AND deleted_at IS NULL')
      .get(parsed.id) as CardTarget['card'] | undefined
    if (!c) return null
    return { kind: 'card', key: `card:${c.id}`, workspace: String(c.workspace ?? ''), card: c }
  }
  if (parsed.kind === 'chat') {
    if (!deps.bots().some(b => b.slug === parsed.slug)) return null
    // A chat is the person's OWN, so its workspace is the one it works in for THEM.
    return { kind: 'chat', key: `chat:${parsed.slug}`, workspace: deps.chatWorkspace(viewerId, parsed.slug), slug: parsed.slug }
  }
  const e = db.prepare("SELECT id, workspace, user_id FROM external_sessions WHERE id = ? AND status != 'ended'").get(parsed.id) as
    | { id: number; workspace: string; user_id: number }
    | undefined
  if (!e) return null
  return { kind: 'external', key: `external:${e.id}`, workspace: e.workspace, id: e.id, user_id: e.user_id }
}

/** Is this person the owner of this session? (Install admins pass separately.) */
export function ownsSession(db: Database, userId: number, target: SessionTarget): boolean {
  if (target.kind === 'chat') return true // listed and resolved per person: it is their own chat by construction
  if (target.kind === 'external') return target.user_id === userId
  const c = target.card
  if (c.created_by === userId || c.assigned_user_id === userId) return true
  return !!db.prepare('SELECT 1 FROM objective_assignees WHERE objective_id = ? AND user_id = ?').get(c.id, userId)
}

/**
 * Steps 1-4 of the wall: may this caller reach this session in this workspace?
 * Used by both the command and the thread read.
 */
export function checkSessionAccess(db: Database, caller: CommandCaller, workspace: string, key: string, deps: SessionCommandDeps): AccessResult {
  if (caller.kind !== 'person') {
    // Resolve the target only to log where it really lives; never to act on it.
    const viewer = caller.kind === 'other' ? (caller.userId ?? 0) : 0
    let target: SessionTarget | null = null
    try {
      target = resolveSessionTarget(db, key, viewer, deps)
    } catch {
      target = null
    }
    const tokenWs = caller.kind === 'card_token' ? caller.workspace : null
    const crossed = !!tokenWs && ((target && target.workspace !== tokenWs) || (!!workspace && workspace !== tokenWs))
    return refuse(
      403,
      crossed ? 'cross_workspace' : 'not_a_person',
      crossed
        ? 'A card session cannot command a session in another workspace.'
        : 'Only a person signed in to the app can command a session. Agent keys, card sessions and bots cannot.',
      target,
    )
  }
  const ws = String(workspace ?? '').trim()
  if (!ws || ws === 'all') return refuse(400, 'bad_request', 'Pick one workspace: sessions are commanded one workspace at a time.')
  if (caller.role === 'admin') {
    if (!db.prepare('SELECT 1 FROM workspaces WHERE slug = ?').get(ws)) return refuse(404, 'unknown_workspace', `No workspace '${ws}'`)
  } else if (!userHasWorkspace(caller.id, ws)) {
    return refuse(403, 'not_in_workspace', `No access to workspace '${ws}'`)
  }
  if (!parseSessionKey(key)) return refuse(400, 'bad_request', 'Unknown session.')
  const target = resolveSessionTarget(db, key, caller.id, deps)
  if (!target) return refuse(404, 'not_found', 'That session is gone.')
  if (target.workspace !== ws) {
    return refuse(403, 'cross_workspace', `That session is not in ${ws}. Sessions are commanded only inside their own workspace.`, target)
  }
  if (caller.role !== 'admin' && !ownsSession(db, caller.id, target)) {
    return refuse(403, 'not_owner', 'Only the owner of this session or an install admin can command it.', target)
  }
  return { ok: true, target }
}

/** The kind has a way in from here (step 6). */
export function commandChannel(target: SessionTarget): { ok: true } | { ok: false; note: string } {
  return target.kind === 'external' ? { ok: false, note: NO_COMMAND_CHANNEL_NOTE } : { ok: true }
}

export interface AuditInput {
  caller: CommandCaller
  workspace: string
  key: string
  target: SessionTarget | null
  outcome: 'sent' | 'refused'
  reason?: SessionCommandRefusal | null
  detail?: string | null
  textChars: number
}

/** One audit row. Returns its id (0 when the write failed: the audit never blocks a refusal). */
export function auditSessionCommand(db: Database, a: AuditInput): number {
  const userId = a.caller.kind === 'person' ? a.caller.id : a.caller.kind === 'other' ? a.caller.userId : null
  const callerWs = a.caller.kind === 'card_token' ? a.caller.workspace : null
  try {
    const r = db
      .prepare(
        `INSERT INTO session_command_audit (user_id, auth_via, caller_workspace, workspace, session_key, target_workspace, outcome, reason, detail, text_chars)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        userId,
        a.caller.via,
        callerWs,
        String(a.workspace ?? '').slice(0, 120),
        String(a.key ?? '').slice(0, 120),
        a.target ? a.target.workspace : null,
        a.outcome,
        a.reason ?? null,
        a.detail ?? null,
        Math.max(0, Math.floor(a.textChars || 0)),
      )
    if (a.outcome === 'refused') {
      console.warn(
        `[session-command] REFUSED ${a.reason} via=${a.caller.via} user=${userId ?? '-'} caller_ws=${callerWs ?? '-'} ws=${a.workspace || '-'} key=${a.key || '-'} target_ws=${a.target?.workspace ?? '-'}${a.detail ? ` detail=${a.detail}` : ''}`,
      )
    }
    return Number(r.lastInsertRowid)
  } catch (err) {
    console.error('[session-command] audit write failed:', err instanceof Error ? err.message : err)
    return 0
  }
}

/** Record what the delivery route answered on a sent row (e.g. `status:409`). */
export function noteDeliveryStatus(db: Database, auditId: number, status: number): void {
  if (!auditId) return
  try {
    db.prepare('UPDATE session_command_audit SET detail = ? WHERE id = ?').run(`status:${status}`, auditId)
  } catch {
    /* audit only */
  }
}

// ── the short thread the panel shows ──

const clipTurn = (s: string) => clip(s, 1500, { fitWithinMax: false })

/** A card's transcript → the last lines a person said and the worker answered. Tool chatter is left out. */
export function cardThreadItems(messages: SessionMessage[], limit = SESSION_THREAD_ITEMS): SessionThreadItem[] {
  const out: SessionThreadItem[] = []
  for (const m of messages) {
    const text = (m.text ?? '').trim()
    if (!text || m.streaming) continue
    if (m.type === 'followup') out.push({ role: 'you', text: clipTurn(text), at: m.timestamp ?? null })
    else if (m.type === 'assistant') out.push({ role: 'session', text: clipTurn(text), at: m.timestamp ?? null })
    else if (m.type === 'error') out.push({ role: 'system', text: clipTurn(text), at: m.timestamp ?? null })
  }
  return out.slice(-limit)
}

/** A bot chat's main lane → the same shape. Tool rows are left out. */
export function chatThreadItems(rows: Array<{ role: string; content: string; created_at: string }>, limit = SESSION_THREAD_ITEMS): SessionThreadItem[] {
  const out: SessionThreadItem[] = []
  for (const r of rows) {
    const text = String(r.content ?? '').trim()
    if (!text) continue
    if (r.role === 'user') out.push({ role: 'you', text: clipTurn(text), at: r.created_at })
    else if (r.role === 'assistant') out.push({ role: 'session', text: clipTurn(text), at: r.created_at })
    else if (r.role === 'error') out.push({ role: 'system', text: clipTurn(text), at: r.created_at })
  }
  return out.slice(-limit)
}
