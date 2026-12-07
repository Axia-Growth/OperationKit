// ── Running work: a person's sessions in ONE workspace (obj 901867) ──
//
// READ-ONLY. Builds the list GET /api/sessions?workspace=<slug> answers with:
// every session the server knows about that this person may see, in that one
// workspace. Nothing here starts, stops or messages a session.
//
// WHAT IS LISTED (the inventory is docs/wiki/Running-Work-Sessions.md):
//   card     a card in `planning` / `working` (or `review` with an agent still
//            on it). Live = its tmux / jail session is up (tmuxSessionAlive, the
//            same check the state poller uses).
//   review   a card in `ai_review` (its reviewer session, ai_review_session_id).
//   bot_chat the person's OWN chat with a bot, when that chat's workspace
//            (engine.workspaceFor) is this one. Replying = a turn is in flight
//            (engine.isAgentChatRunning, the check behind the bot row's dot).
//   external a terminal / other-machine session from external_sessions. Nothing
//            writes that table yet, so this is normally empty.
//
// THE WALL. Every query is pinned to the ONE requested workspace, and card
// rows also carry the board's visibility predicate (visibilityClause, the same
// membership read the board list and the card page use): a member sees only the
// cards those would show them, so no row links to a card that refuses to open. A chat is listed in exactly one workspace
// (the one its tools act in), and only to the person whose chat it is. The
// route refuses a workspace the caller is not a member of (admins: any).
import type { Database } from 'better-sqlite3'
import {
  compareSessions,
  EXTERNAL_SESSIONS_EMPTY_NOTE,
  type SessionRow,
  type SessionsResponse,
  type SessionState,
} from '@operationkit/shared'
import { visibilityClause } from '../lib/agent-control.js'

/** An external session quiet for this long is shown as stale, not running. */
export const EXTERNAL_SESSION_STALE_SECONDS = 300

export interface SessionsViewer {
  id: number
  role: string
}

export interface SessionsDeps {
  /** Is this tmux / jail session up right now? (tmuxSessionAlive on the host.) */
  isAlive: (sessionId: string) => boolean
  /** The chat bots installed here. */
  bots: () => Array<{ slug: string; name: string }>
  /** The ONE workspace a person's chat with a bot works in ('' = none). */
  chatWorkspace: (userId: number, slug: string) => string
  /** Is a reply in flight in any lane of this person's chat with this bot (in memory)? */
  chatRunning: (userId: number, slug: string) => boolean
  /** Clock, for staleness. */
  nowMs?: () => number
}

const THIS_INSTALL = { kind: 'this_install' as const, label: 'This install' }

interface CardRow {
  id: number
  title: string
  status: string
  session_id: string | null
  ai_review_session_id: string | null
  planning_session_id: string | null
  agent_context: string | null
  updated_at: string | null
}

/**
 * The board's visibility for this viewer, pinned to one workspace. null = sees no card there.
 *
 * Built from the SAME membership read the board list and the card page use
 * (visibilityClause → getUserWorkspaces, services/objectives-helpers.ts
 * canReadObjective), so a row here never links to a card that would refuse to
 * open. If that read changes, this list follows it.
 */
export function cardScope(_db: Database, viewer: SessionsViewer, workspace: string): { sql: string; params: unknown[] } | null {
  return visibilityClause({ id: viewer.id, role: viewer.role, allowWorkspaces: [workspace] }, workspace)
}

function botSlugOf(agentContext: string | null): string | null {
  const v = (agentContext ?? '').trim()
  return v && v !== 'general' ? v : null
}

/** One card → at most one row, with a status that matches what is really running. */
export function cardSessionRow(r: CardRow, isAlive: (sid: string) => boolean): SessionRow | null {
  const base = {
    key: `card:${r.id}`,
    title: r.title,
    card_id: r.id,
    bot_slug: botSlugOf(r.agent_context),
    where: THIS_INSTALL,
    href: `/o/${r.id}`,
    last_activity_at: r.updated_at,
  }
  const alive = (sid: string | null) => !!sid && isAlive(sid)
  const row = (kind: SessionRow['kind'], state: SessionState, state_label: string): SessionRow => ({ ...base, kind, state, state_label })
  switch (r.status) {
    case 'working':
      if (!r.session_id) return row('card', 'starting', 'Starting')
      return alive(r.session_id) ? row('card', 'running', 'Running') : row('card', 'stale', 'Session not running')
    case 'planning':
      return alive(r.planning_session_id) ? row('card', 'running', 'Planning') : null
    case 'ai_review':
      return alive(r.ai_review_session_id) ? row('review', 'running', 'AI review running') : row('review', 'starting', 'AI review starting')
    case 'review':
      // The board shows a review card with a live agent under Working; list it only while that agent is up.
      return alive(r.session_id) ? row('card', 'running', 'Agent finishing up') : null
    default:
      return null
  }
}

function loadCards(db: Database, viewer: SessionsViewer, workspace: string, isAlive: (sid: string) => boolean): SessionRow[] {
  const scope = cardScope(db, viewer, workspace)
  if (!scope) return []
  const rows = db
    .prepare(
      `SELECT o.id, o.title, o.status, o.session_id, o.ai_review_session_id, o.planning_session_id, o.agent_context, o.updated_at
         FROM objectives o
        WHERE o.deleted_at IS NULL
          AND o.workspace = ?
          AND ${scope.sql}
          AND (o.status IN ('working', 'ai_review')
               OR (o.status = 'planning' AND o.planning_session_id IS NOT NULL)
               OR (o.status = 'review' AND o.session_id IS NOT NULL))
        ORDER BY o.updated_at DESC, o.id DESC
        LIMIT 200`,
    )
    .all(workspace, ...scope.params) as CardRow[]
  const out: SessionRow[] = []
  for (const r of rows) {
    const row = cardSessionRow(r, isAlive)
    if (row) out.push(row)
  }
  return out
}

function loadChats(db: Database, viewer: SessionsViewer, workspace: string, deps: SessionsDeps): SessionRow[] {
  const lastBySlug = new Map<string, string>()
  for (const r of db
    .prepare('SELECT agent_slug, MAX(created_at) AS last_at FROM agent_chat_messages WHERE user_id = ? GROUP BY agent_slug')
    .all(viewer.id) as Array<{ agent_slug: string; last_at: string | null }>) {
    if (r.last_at) lastBySlug.set(r.agent_slug, r.last_at)
  }
  const out: SessionRow[] = []
  for (const bot of deps.bots()) {
    // The same in-memory check the bot row's Working / Idle dot uses (bot-work.ts), so the two never disagree.
    const running = deps.chatRunning(viewer.id, bot.slug)
    const last = lastBySlug.get(bot.slug) ?? null
    // An open chat = one the person has used (or one replying right now). A bot never talked to is not a session.
    if (!running && !last) continue
    if (deps.chatWorkspace(viewer.id, bot.slug) !== workspace) continue
    out.push({
      key: `chat:${bot.slug}`,
      kind: 'bot_chat',
      title: bot.name,
      card_id: null,
      bot_slug: bot.slug,
      state: running ? 'running' : 'idle',
      state_label: running ? 'Replying' : 'Idle',
      where: THIS_INSTALL,
      href: `/chat/${encodeURIComponent(bot.slug)}`,
      last_activity_at: last,
    })
  }
  return out
}

interface ExternalRow {
  id: number
  user_id: number
  machine: string
  kind: 'tui' | 'remote'
  harness: string | null
  label: string
  status: 'running' | 'waiting' | 'idle'
  card_id: number | null
  last_seen_at: string
}

const EXTERNAL_LABELS: Record<SessionState, string> = { running: 'Running', waiting: 'Waiting', idle: 'Idle', starting: 'Starting', stale: 'Not heard from' }

/** SQLite `datetime('now')` text → ms. */
function sqliteMs(t: string): number {
  return Date.parse(t.includes('T') ? t : `${t.replace(' ', 'T')}Z`)
}

function loadExternal(db: Database, viewer: SessionsViewer, workspace: string, deps: SessionsDeps): { rows: SessionRow[]; registered: number } {
  // A member sees their own terminal / machine sessions; an admin sees every one in the workspace.
  const own = viewer.role === 'admin' ? '' : ' AND user_id = ?'
  const params: unknown[] = viewer.role === 'admin' ? [workspace] : [workspace, viewer.id]
  const rows = db
    .prepare(
      `SELECT id, user_id, machine, kind, harness, label, status, card_id, last_seen_at
         FROM external_sessions WHERE workspace = ? AND status != 'ended'${own}
        ORDER BY last_seen_at DESC LIMIT 100`,
    )
    .all(...params) as ExternalRow[]
  const now = (deps.nowMs ?? Date.now)()
  // A linked card is only linked when the viewer may open it.
  const scope = cardScope(db, viewer, workspace)
  const canOpen = (id: number) =>
    !!scope && !!db.prepare(`SELECT 1 FROM objectives o WHERE o.id = ? AND o.workspace = ? AND o.deleted_at IS NULL AND ${scope.sql}`).get(id, workspace, ...scope.params)
  const out = rows.map((r): SessionRow => {
    const linked = r.card_id != null && canOpen(r.card_id) ? r.card_id : null
    const stale = now - sqliteMs(r.last_seen_at) > EXTERNAL_SESSION_STALE_SECONDS * 1000
    const state: SessionState = stale ? 'stale' : r.status
    const what = [r.harness, r.label].filter(Boolean).join(' · ')
    return {
      key: `external:${r.id}`,
      kind: 'external',
      title: what || (r.kind === 'tui' ? 'Terminal session' : 'Remote session'),
      card_id: linked,
      bot_slug: null,
      state,
      state_label: EXTERNAL_LABELS[state],
      where: r.kind === 'tui' ? { kind: 'tui', label: `Terminal on ${r.machine}` } : { kind: 'machine', label: r.machine },
      href: linked != null ? `/o/${linked}` : null,
      last_activity_at: r.last_seen_at,
    }
  })
  return { rows: out, registered: out.length }
}

/** The whole list for one viewer in one workspace. The caller has already checked the workspace is theirs. */
export function buildSessions(db: Database, viewer: SessionsViewer, workspace: string, deps: SessionsDeps): SessionsResponse {
  const cards = loadCards(db, viewer, workspace, deps.isAlive)
  const chats = loadChats(db, viewer, workspace, deps)
  const external = loadExternal(db, viewer, workspace, deps)
  const sessions = [...cards, ...chats, ...external.rows].sort(compareSessions)
  return {
    workspace,
    sessions,
    external: {
      registered: external.registered,
      note: external.registered > 0 ? '' : EXTERNAL_SESSIONS_EMPTY_NOTE,
    },
    generated_at: new Date((deps.nowMs ?? Date.now)()).toISOString(),
  }
}

// ── the registry's write side (for the later card that attaches them; no route calls these yet) ──

export interface RegisterExternalSession {
  workspace: string
  user_id: number
  machine: string
  kind: 'tui' | 'remote'
  harness?: string | null
  label?: string
  card_id?: number | null
}

/** Register a terminal / other-machine session. Returns its id. */
export function registerExternalSession(db: Database, s: RegisterExternalSession): number {
  const r = db
    .prepare(
      `INSERT INTO external_sessions (workspace, user_id, machine, kind, harness, label, card_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(s.workspace, s.user_id, s.machine.slice(0, 120), s.kind, s.harness ?? null, (s.label ?? '').slice(0, 200), s.card_id ?? null)
  return Number(r.lastInsertRowid)
}

/** A heartbeat (optionally with a new status). `ended` closes the row for good. */
export function heartbeatExternalSession(db: Database, id: number, status?: 'running' | 'waiting' | 'idle' | 'ended'): boolean {
  const r = status
    ? db
        .prepare(
          `UPDATE external_sessions SET last_seen_at = datetime('now'), status = ?,
             ended_at = CASE WHEN ? = 'ended' THEN datetime('now') ELSE ended_at END
           WHERE id = ? AND status != 'ended'`,
        )
        .run(status, status, id)
    : db.prepare("UPDATE external_sessions SET last_seen_at = datetime('now') WHERE id = ? AND status != 'ended'").run(id)
  return r.changes > 0
}
