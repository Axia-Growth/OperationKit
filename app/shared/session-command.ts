// ── Command a session from Running work (obj 901868) ──
//
// The owner (or an install admin) types into one of their own sessions from the
// Running work list and sees the reply in the same place:
//
//   POST /api/sessions/command  { workspace, key, text }
//   GET  /api/sessions/thread?workspace=<slug>&key=<row key>
//
// `key` is a SessionRow key from GET /api/sessions (`card:<id>`, `chat:<slug>`,
// `external:<id>`). The wall (services/session-command.ts):
//   - a person signed in to the app, never an agent key, a card's session token
//     or a card browser;
//   - the session belongs to the workspace in the request, and the person is in
//     that workspace (an admin: any workspace that exists);
//   - the person owns the session (a card they created / are assigned to, their
//     own bot chat) or is an install admin.
// Every command, allowed or refused, is one `session_command_audit` row.
//
// A command that names a hard stop (move money / payment details, revoke or
// mint credentials / widen scopes, Cloudflare DNS or Access, a deploy, a
// production-issue merge, the reserved PR) is refused HERE. Those keep their own
// approval paths (the card page, a decision, a delegation grant, the bot chat);
// this list is never a second door to them.

export type SessionCommandRefusal =
  | 'not_a_person'
  | 'bad_request'
  | 'unknown_workspace'
  | 'not_in_workspace'
  | 'not_found'
  | 'cross_workspace'
  | 'not_owner'
  | 'hard_stop'
  | 'no_command_channel'

export type SessionCommandHardStop = 'money' | 'credentials' | 'dns_access' | 'deploy' | 'production_issue' | 'reserved_pr'

export interface SessionCommandRequest {
  workspace: string
  key: string
  text: string
}

/** Who said a line in the short thread the panel shows. */
export type SessionThreadRole = 'you' | 'session' | 'system'

export interface SessionThreadItem {
  role: SessionThreadRole
  text: string
  at: string | null
}

export interface SessionThreadResponse {
  key: string
  workspace: string
  items: SessionThreadItem[]
  /** Can this session take a command at all (false for terminals / other machines today). */
  can_command: boolean
  /** Why not, in plain words, when can_command is false. */
  note: string
}

/** Max characters in one command (the bot chat's own limit). */
export const SESSION_COMMAND_MAX_CHARS = 8000

/** How many recent lines the thread read returns. */
export const SESSION_THREAD_ITEMS = 12

/** Shown on a terminal / other-machine row: there is no way in yet. */
export const NO_COMMAND_CHANNEL_NOTE =
  'Sessions on other machines and terminals cannot take commands from here yet: nothing attaches them to this install.'

/** Parse a Running work row key. null = not a key this route knows. */
export function parseSessionKey(key: unknown): { kind: 'card'; id: number } | { kind: 'chat'; slug: string } | { kind: 'external'; id: number } | null {
  if (typeof key !== 'string') return null
  const m = /^(card|chat|external):(.+)$/.exec(key.trim())
  if (!m) return null
  if (m[1] === 'chat') return /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(m[2]) ? { kind: 'chat', slug: m[2] } : null
  if (!/^\d{1,12}$/.test(m[2])) return null
  const id = Number(m[2])
  return m[1] === 'card' ? { kind: 'card', id } : { kind: 'external', id }
}
