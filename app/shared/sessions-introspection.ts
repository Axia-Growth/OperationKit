// ── Running work: one list of a person's sessions in ONE workspace (obj 901867) ──
//
// GET /api/sessions?workspace=<slug> answers with this shape. The list is a
// READ-ONLY view; sending commands into a session is a later card.
//
// Kinds, and where each one's truth comes from on the server
// (services/sessions-introspection.ts):
//   card      a card's worker session (planning / working, or review with an
//             agent still on it). Live = its tmux / jail session is up right now
//             (tmuxSessionAlive, the check the state poller uses).
//   review    a card in AI review (its reviewer session, same live check).
//   bot_chat  the person's own chat with a bot, listed in the ONE workspace
//             that chat works in. Replying = a reply is in flight right now (the same
//             in-memory check behind the bot row's Working / Idle dot).
//   external  a session on another machine or in a terminal (TUI / CLI),
//             registered in external_sessions. Nothing writes that table yet:
//             the registry exists so a later card can attach them, and the list
//             says so instead of showing made-up rows.

export type SessionKind = 'card' | 'review' | 'bot_chat' | 'external'

/**
 * running  — confirmed live right now (a heart-beaten lease / a running turn /
 *            a fresh external heartbeat)
 * starting — the card says it is working but no live session is confirmed yet
 * waiting  — a session is parked on something (e.g. an external session that
 *            reported it is waiting)
 * idle     — nothing running (a bot chat between replies)
 * stale    — it was running, but its heartbeat has gone quiet
 */
export type SessionState = 'running' | 'starting' | 'waiting' | 'idle' | 'stale'

/** Where a session runs. `this_install` is the server you are looking at. */
export type SessionWhereKind = 'this_install' | 'machine' | 'tui'

export interface SessionWhere {
  kind: SessionWhereKind
  /** "This install", a machine name, or "Terminal on <machine>". */
  label: string
}

export interface SessionRow {
  /** Stable key, e.g. `card:901867`, `chat:operation-kit-dev`, `external:12`. */
  key: string
  kind: SessionKind
  title: string
  /** For card / review rows: the card number. */
  card_id: number | null
  /** For bot_chat rows (and cards a bot works): the bot slug. */
  bot_slug: string | null
  state: SessionState
  /** Plain words for the state, e.g. "Running", "Replying", "Idle". */
  state_label: string
  where: SessionWhere
  /** The existing page that shows this session (card page or bot chat); null when there is none. */
  href: string | null
  /** Newest activity we know of (ISO-ish SQLite time), for sorting and "5m ago". */
  last_activity_at: string | null
}

export interface SessionsResponse {
  workspace: string
  sessions: SessionRow[]
  /**
   * The other-machine / terminal registry. `registered` is how many rows it
   * holds for this workspace and person (0 until something registers them).
   */
  external: { registered: number; note: string }
  generated_at: string
}

/** The note shown under an empty "Other machines and terminals" group. */
export const EXTERNAL_SESSIONS_EMPTY_NOTE =
  'No sessions from other machines or terminals are registered yet. This install only tracks the work it runs itself.'

/** Sort order inside the list: live first, then by newest activity. */
const STATE_RANK: Record<SessionState, number> = { running: 0, waiting: 1, starting: 2, stale: 3, idle: 4 }

export function compareSessions(a: SessionRow, b: SessionRow): number {
  const r = STATE_RANK[a.state] - STATE_RANK[b.state]
  if (r !== 0) return r
  const ta = a.last_activity_at ?? ''
  const tb = b.last_activity_at ?? ''
  if (ta !== tb) return ta < tb ? 1 : -1
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

/** Is this row live right now (counts toward "N running")? */
export function isLiveSession(row: Pick<SessionRow, 'state'>): boolean {
  return row.state === 'running' || row.state === 'waiting'
}
