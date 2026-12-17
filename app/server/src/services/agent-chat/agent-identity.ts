/**
 * Agent identity (obj 903028, multiplayer phase 6, spec §4.4 + §9.1).
 *
 * A Team agent gets its OWN mailbox: one `users` row with `kind = 'agent'`
 * and `agent_slug = <slug>`, pointed at by `agent_chat_bot_meta.identity_user_id`.
 * Because `user_google_connections`, `user_github_tokens` and user-scoped
 * secrets are all keyed by `user_id`, the agent's Gmail (and, in phase 8, its
 * GitHub) reuse those tables and their crypto unchanged.
 *
 * The identity user can never sign in: its `password_hash` is not a bcrypt hash,
 * it has no `email` (so no email link and no Cloudflare Access match), login and
 * the user pickers skip `kind = 'agent'`, and Settings → Users lists it apart.
 *
 * The setup is three steps, each refused until the one before it passed:
 *   1. the owner (or a manager) enters the mailbox address the agent uses
 *      (`setAgentIdentityEmail`: an allowed domain, not a person's address, not
 *      another agent's);
 *   2. Connect opens Google sign-in for that identity (`agentIdentityConnectUrl`),
 *      the signed state carries the address it expects;
 *   3. the callback stores the grant ONLY when the account that signed in is that
 *      address (`checkIdentityCallback`), else nothing is stored and it says who
 *      signed in instead.
 * `checkAgentIdentity` re-runs the live checks (token refresh + Gmail profile).
 *
 * All of it is inert while `settings.multiplayer_agents_enabled` is off, and only
 * a Team agent has an identity mailbox (a Private agent keeps using its owner's
 * own account, exactly as before).
 */
import { getDb } from '../../db/index.js'
import {
  getForUser,
  getOAuthClient,
  buildAuthUrl,
  deleteForUser,
  disconnect,
  getAccessTokenForUser,
  googleApiFetch,
} from '../user-google-connections.js'
import { deleteForUser as deleteGithubForUser, getForUser as getGithubForUser } from '../user-github-tokens.js'
import { deleteSecret } from '../secrets-store.js'
import { AgentAccessError, getAgentMeta, multiplayerAgentsEnabled, recordAgentAudit } from './agent-access.js'

/** Default identity scopes: read the agent's own inbox and save drafts. No send scope (sends need approval, §8). */
export const AGENT_IDENTITY_GOOGLE_SCOPES: readonly string[] = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
]

/** Not a bcrypt hash: `bcrypt.compare` is always false, so a password login can never succeed. */
const UNUSABLE_PASSWORD = '!agent-identity-no-login'

export const AGENT_IDENTITY_DOMAINS_SETTING = 'agent_identity_email_domains'

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/

export function normaliseEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const e = v.trim().toLowerCase()
  return e.length <= 254 && EMAIL_RE.test(e) ? e : null
}

/** True for a `users` row that is an agent identity (never a person). */
export function isAgentIdentityUser(userId: number): boolean {
  const row = getDb().prepare('SELECT kind FROM users WHERE id = ?').get(userId) as { kind?: string } | undefined
  return row?.kind === 'agent'
}

/**
 * Which mailbox domains an agent identity may use. `settings.agent_identity_email_domains`
 * (comma list) when set; otherwise the domains of the install admins' own addresses
 * (their app email and their connected Google account), so an agent mailbox lives
 * on the business's own Google Workspace.
 */
export function agentIdentityDomains(): string[] {
  const db = getDb()
  const set = (db.prepare('SELECT value FROM settings WHERE key = ?').get(AGENT_IDENTITY_DOMAINS_SETTING) as { value?: string } | undefined)?.value
  const clean = (d: string) => d.trim().toLowerCase().replace(/^@/, '')
  if (set && set.trim()) return [...new Set(set.split(',').map(clean).filter(d => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)))]
  const rows = db.prepare(
    `SELECT u.email AS a, g.google_email AS b FROM users u
       LEFT JOIN user_google_connections g ON g.user_id = u.id
      WHERE u.role = 'admin' AND COALESCE(u.kind, 'person') = 'person'`,
  ).all() as Array<{ a: string | null; b: string | null }>
  const out = new Set<string>()
  for (const r of rows) for (const e of [r.a, r.b]) {
    const n = normaliseEmail(e)
    if (n) out.add(n.split('@')[1])
  }
  return [...out].sort()
}

export type IdentityRefusal = 'multiplayer_disabled' | 'not_team' | 'bad_email' | 'domain_not_allowed' | 'email_is_a_person' | 'email_used_by_agent'

const REFUSAL_TEXT: Record<IdentityRefusal, string> = {
  multiplayer_disabled: 'Team agents are not switched on for this install.',
  not_team: 'Only a Team agent gets its own mailbox. A Private agent uses its owner\'s account.',
  bad_email: 'Enter one email address, like ai@yourcompany.com.',
  domain_not_allowed: 'That address is not on one of this install\'s own domains.',
  email_is_a_person: 'That address belongs to a person here. Give the agent its own mailbox.',
  email_used_by_agent: 'Another agent already uses that mailbox.',
}

/** Why this address cannot be the agent's mailbox, or null when it can. */
export function identityEmailRefusal(slug: string, email: string | null): IdentityRefusal | null {
  if (!multiplayerAgentsEnabled()) return 'multiplayer_disabled'
  const meta = getAgentMeta(slug)
  if (!meta || meta.visibility !== 'team') return 'not_team'
  if (!email) return 'bad_email'
  const domains = agentIdentityDomains()
  if (!domains.includes(email.split('@')[1])) return 'domain_not_allowed'
  const db = getDb()
  const person = db.prepare(
    `SELECT u.id FROM users u LEFT JOIN user_google_connections g ON g.user_id = u.id
      WHERE COALESCE(u.kind, 'person') = 'person'
        AND (lower(trim(u.email)) = ? OR lower(g.google_email) = ?) LIMIT 1`,
  ).get(email, email)
  if (person) return 'email_is_a_person'
  const agent = db.prepare(
    `SELECT slug FROM agent_chat_bot_meta WHERE lower(identity_email) = ? AND slug != ?
     UNION SELECT u.agent_slug FROM users u JOIN user_google_connections g ON g.user_id = u.id
      WHERE u.kind = 'agent' AND lower(g.google_email) = ? AND u.agent_slug != ? LIMIT 1`,
  ).get(email, slug, email, slug)
  if (agent) return 'email_used_by_agent'
  return null
}

function refuse(code: IdentityRefusal): never {
  throw new AgentAccessError(code, REFUSAL_TEXT[code], code === 'multiplayer_disabled' ? 409 : 400)
}

export function identityRow(slug: string): { identity_user_id: number | null; identity_email: string | null } {
  getAgentMeta(slug)
  const row = getDb().prepare('SELECT identity_user_id, identity_email FROM agent_chat_bot_meta WHERE slug = ?').get(slug) as
    { identity_user_id: number | null; identity_email: string | null } | undefined
  return row ?? { identity_user_id: null, identity_email: null }
}

/** The identity user for an agent, created on first use (kind 'agent', no login, no email). */
export function ensureIdentityUser(slug: string): number {
  const db = getDb()
  const current = identityRow(slug).identity_user_id
  if (typeof current === 'number' && isAgentIdentityUser(current)) return current
  const base = `agent:${slug}`
  let username = base
  for (let i = 2; db.prepare('SELECT 1 FROM users WHERE username = ?').get(username); i++) username = `${base}-${i}`
  const res = db.prepare(
    `INSERT INTO users (username, password_hash, role, kind, agent_slug) VALUES (?, ?, 'member', 'agent', ?)`,
  ).run(username, UNUSABLE_PASSWORD, slug)
  const id = Number(res.lastInsertRowid)
  db.prepare('UPDATE agent_chat_bot_meta SET identity_user_id = ? WHERE slug = ?').run(id, slug)
  return id
}

/**
 * Step 1: the mailbox address the agent uses. Creates the identity user if
 * needed. A Google grant stored for a DIFFERENT address is dropped (it would
 * otherwise keep reading the old mailbox). Audited, address only.
 */
export function setAgentIdentityEmail(slug: string, rawEmail: unknown, actorUserId: number): AgentIdentityStatus {
  const email = normaliseEmail(rawEmail)
  const refusal = identityEmailRefusal(slug, email)
  if (refusal) refuse(refusal)
  const db = getDb()
  db.transaction(() => {
    const uid = ensureIdentityUser(slug)
    const before = identityRow(slug).identity_email
    db.prepare('UPDATE agent_chat_bot_meta SET identity_email = ? WHERE slug = ?').run(email, slug)
    const conn = getForUser(uid)
    if (conn && conn.google_email.toLowerCase() !== email) deleteForUser(uid)
    recordAgentAudit({ slug, event: 'identity_changed', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { step: 'address', from: before, to: email } })
  })()
  return agentIdentityStatus(slug)
}

export interface AgentIdentityCheck { key: 'address' | 'google' | 'token' | 'gmail'; ok: boolean | null; detail: string }

export interface AgentIdentityStatus {
  enabled: boolean
  team: boolean
  identity_email: string | null
  allowed_domains: string[]
  google_configured: boolean
  google: { connected: boolean; email: string | null; matches: boolean; last_error: string | null; last_refreshed_at: string | null; connected_at: string | null }
  /** Green / red / not yet (null) per step, from stored state. `checkAgentIdentity` adds the live ones. */
  checks: AgentIdentityCheck[]
}

/** What the Identity tab shows. Names and states only, never a token. */
export function agentIdentityStatus(slug: string): AgentIdentityStatus {
  const enabled = multiplayerAgentsEnabled()
  const meta = getAgentMeta(slug)
  const team = !!meta && meta.visibility === 'team'
  const { identity_user_id: uid, identity_email: email } = identityRow(slug)
  const conn = typeof uid === 'number' ? getForUser(uid) : null
  const matches = !!conn && !!email && conn.google_email.toLowerCase() === email
  const checks: AgentIdentityCheck[] = [
    { key: 'address', ok: email ? true : null, detail: email ? `Mailbox ${email}` : 'No mailbox address yet' },
    {
      key: 'google',
      ok: !email ? null : matches ? !conn!.last_error : conn ? false : null,
      detail: !conn ? 'Not connected yet' : !matches ? `Connected as ${conn.google_email}, expected ${email}` : conn.last_error ? `Google answered: ${conn.last_error}` : `Connected as ${conn.google_email}`,
    },
  ]
  return {
    enabled,
    team,
    identity_email: email,
    allowed_domains: enabled ? agentIdentityDomains() : [],
    google_configured: getOAuthClient() !== null,
    google: {
      connected: !!conn,
      email: conn?.google_email ?? null,
      matches,
      last_error: conn?.last_error ?? null,
      last_refreshed_at: conn?.last_refreshed_at ?? null,
      connected_at: conn?.connected_at ?? null,
    },
    checks,
  }
}

/** Step 2: the Google consent URL for the agent's identity (state carries the expected address). */
export function agentIdentityConnectUrl(slug: string, returnTo: string): string {
  if (!multiplayerAgentsEnabled()) refuse('multiplayer_disabled')
  const meta = getAgentMeta(slug)
  if (!meta || meta.visibility !== 'team') refuse('not_team')
  const { identity_user_id: uid, identity_email: email } = identityRow(slug)
  if (typeof uid !== 'number' || !email) throw new AgentAccessError('no_address', 'Enter the agent\'s mailbox address first.', 400)
  const client = getOAuthClient()
  if (!client) throw new AgentAccessError('google_not_configured', 'Google sign-in is not set up on this server.', 503)
  return buildAuthUrl(uid, client, { scopes: AGENT_IDENTITY_GOOGLE_SCOPES, returnTo, expectEmail: email })
}

export type IdentityCallbackResult = { ok: true } | { ok: false; error: 'wrong_account' | 'identity_changed'; signed_in_as?: string }

/**
 * Step 3, called by the Google callback BEFORE it stores anything. `uid` comes
 * from the signed state. A state minted for an agent identity must carry the
 * expected address, the identity must still expect it, and the account that
 * signed in must be exactly it. A person's own connect (no expected address,
 * a person user id) passes through unchanged.
 */
export function checkIdentityCallback(uid: number, expectedEmail: string | null, actualEmail: string): IdentityCallbackResult {
  const isAgent = isAgentIdentityUser(uid)
  if (!isAgent && !expectedEmail) return { ok: true }
  const slug = (getDb().prepare('SELECT agent_slug FROM users WHERE id = ?').get(uid) as { agent_slug?: string | null } | undefined)?.agent_slug ?? null
  const actual = (actualEmail || '').trim().toLowerCase()
  if (!isAgent || !slug || !expectedEmail) return { ok: false, error: 'identity_changed' }
  const row = identityRow(slug)
  if (row.identity_user_id !== uid || row.identity_email !== expectedEmail || !multiplayerAgentsEnabled()) {
    return { ok: false, error: 'identity_changed' }
  }
  if (actual !== expectedEmail) {
    recordAgentAudit({ slug, event: 'identity_failed', actor_kind: 'system', via: 'web', detail: { step: 'google', expected: expectedEmail, signed_in_as: actual || null } })
    return { ok: false, error: 'wrong_account', signed_in_as: actual || undefined }
  }
  recordAgentAudit({ slug, event: 'identity_connected', actor_kind: 'system', via: 'web', detail: { step: 'google', email: actual } })
  return { ok: true }
}

/**
 * Delete every secret stored on an identity user (scopes `user` and `workspace_user`)
 * through the secrets store, so its own audit rows are written. `secrets.user_id` has
 * no foreign key, so nothing cascades when the user row goes (obj 903501, review F1).
 * Only ever called with an identity user's id. Returns the removed NAMES, never a value;
 * callers add them to the audit detail only when there are any (no secrets = the detail is unchanged).
 */
function deleteIdentityUserSecrets(uid: number, actorUserId: number | null): string[] {
  const rows = getDb().prepare(
    "SELECT scope_type, workspace, key FROM secrets WHERE user_id = ? AND scope_type IN ('user', 'workspace_user') ORDER BY scope_type, workspace, key",
  ).all(uid) as Array<{ scope_type: 'user' | 'workspace_user'; workspace: string; key: string }>
  const removed: string[] = []
  for (const r of rows) {
    const scope = r.scope_type === 'user' ? { scopeType: r.scope_type, userId: uid } : { scopeType: r.scope_type, workspace: r.workspace, userId: uid }
    if (deleteSecret(scope, r.key, actorUserId, 'api')) removed.push(r.key)
  }
  return [...new Set(removed)]
}

/**
 * Remove the identity: revoke at Google, drop the grant, forget the address, and
 * delete the agent's stored GitHub token or app key (spec §9.2; obj 903324, review F1)
 * and the secrets stored on the identity user (obj 903501). The identity user row stays.
 */
export async function removeAgentIdentity(slug: string, actorUserId: number): Promise<AgentIdentityStatus> {
  if (!multiplayerAgentsEnabled()) refuse('multiplayer_disabled')
  const { identity_user_id: uid, identity_email: email } = identityRow(slug)
  const result = typeof uid === 'number' ? await disconnect(uid) : { removed: false, revoked: false }
  // Login only in the audit row, never a token.
  const githubLogin = typeof uid === 'number' ? getGithubForUser(uid)?.github_login ?? null : null
  const githubRemoved = typeof uid === 'number' ? deleteGithubForUser(uid) : false
  const secretsRemoved = typeof uid === 'number' && isAgentIdentityUser(uid) ? deleteIdentityUserSecrets(uid, actorUserId) : []
  getDb().prepare('UPDATE agent_chat_bot_meta SET identity_email = NULL WHERE slug = ?').run(slug)
  recordAgentAudit({ slug, event: 'identity_changed', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { step: 'removed', email, revoked: result.revoked, github_removed: githubRemoved, github_login: githubLogin, ...(secretsRemoved.length ? { secrets_removed: secretsRemoved } : {}) } })
  return agentIdentityStatus(slug)
}

/**
 * Take an identity user out for good: revoke its grant at Google, drop the stored
 * grant, delete the `users` row and forget the address. `trg_agent_meta_user_delete_v3`
 * clears `identity_user_id`. Reads rows directly (never `getAgentMeta`, which would
 * create a missing meta row) and does not read the switch: an identity can only have
 * been made while it was on, and it must be removable after it is turned off.
 */
async function dropIdentityUser(uid: number, actorUserId: number | null, step: 'agent_deleted' | 'orphan_removed'): Promise<{ removed: boolean; revoked: boolean }> {
  const db = getDb()
  const user = db.prepare("SELECT agent_slug FROM users WHERE id = ? AND kind = 'agent'").get(uid) as { agent_slug: string | null } | undefined
  if (!user) return { removed: false, revoked: false }
  const meta = db.prepare('SELECT slug, identity_email FROM agent_chat_bot_meta WHERE identity_user_id = ?').get(uid) as
    { slug: string; identity_email: string | null } | undefined
  const result = await disconnect(uid)
  db.transaction(() => {
    db.prepare('UPDATE agent_chat_bot_meta SET identity_email = NULL WHERE identity_user_id = ?').run(uid)
    // Before the user row goes: its secrets would otherwise be orphaned (no foreign key on secrets.user_id).
    const secretsRemoved = deleteIdentityUserSecrets(uid, actorUserId)
    db.prepare("DELETE FROM users WHERE id = ? AND kind = 'agent'").run(uid)
    const slug = meta?.slug ?? user.agent_slug
    if (slug) {
      recordAgentAudit({
        slug, event: 'identity_changed', actor_user_id: actorUserId, actor_kind: actorUserId ? 'person' : 'system', via: 'web',
        detail: { step, email: meta?.identity_email ?? null, revoked: result.revoked, ...(secretsRemoved.length ? { secrets_removed: secretsRemoved } : {}) },
      })
    }
  })()
  return { removed: true, revoked: result.revoked }
}

/** The agent was deleted: its mailbox goes with it (review finding F1, obj 903180). No identity = no write, no call. */
export async function dropIdentityOfDeletedAgent(slug: string, actorUserId: number | null): Promise<{ removed: boolean; revoked: boolean }> {
  const row = getDb().prepare('SELECT identity_user_id FROM agent_chat_bot_meta WHERE slug = ?').get(slug) as { identity_user_id: number | null } | undefined
  const uid = row?.identity_user_id
  if (typeof uid !== 'number') return { removed: false, revoked: false }
  return dropIdentityUser(uid, actorUserId, 'agent_deleted')
}

/** The slug of the agent an identity user belongs to (null = not an identity user, or it names no agent). */
export function identityUserAgentSlug(userId: number): { isIdentity: boolean; slug: string | null } {
  const row = getDb().prepare("SELECT agent_slug FROM users WHERE id = ? AND kind = 'agent'").get(userId) as { agent_slug: string | null } | undefined
  return { isIdentity: !!row, slug: row?.agent_slug ?? null }
}

/** An admin removes an identity whose agent no longer exists (rows stranded before the F1 fix). The caller checks the agent is gone. */
export function dropOrphanedAgentIdentity(userId: number, actorUserId: number): Promise<{ removed: boolean; revoked: boolean }> {
  return dropIdentityUser(userId, actorUserId, 'orphan_removed')
}

/** Live checks (the Identity tab's "Run checks"): token refresh, then Gmail's own profile = the address. */
export async function checkAgentIdentity(slug: string): Promise<AgentIdentityStatus> {
  const status = agentIdentityStatus(slug)
  const uid = identityRow(slug).identity_user_id
  if (!status.enabled || !status.team || typeof uid !== 'number' || !status.google.matches) return status
  let token: string | null = null
  try {
    token = await getAccessTokenForUser(uid, { kind: 'user', userId: uid }, { forceRefresh: true })
  } catch (err) {
    token = null
    status.checks.push({ key: 'token', ok: false, detail: `Token refresh failed: ${err instanceof Error ? err.message : String(err)}` })
    return status
  }
  if (!token) {
    status.checks.push({ key: 'token', ok: false, detail: 'Google would not refresh the sign-in. Connect again.' })
    return status
  }
  status.checks.push({ key: 'token', ok: true, detail: 'Sign-in refreshes' })
  try {
    const res = await googleApiFetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: { Authorization: `Bearer ${token}` } })
    const body = res.ok ? await res.json() as { emailAddress?: string } : null
    const got = (body?.emailAddress || '').toLowerCase()
    status.checks.push(res.ok && got === status.identity_email
      ? { key: 'gmail', ok: true, detail: `Gmail answers as ${got}` }
      : { key: 'gmail', ok: false, detail: res.ok ? `Gmail answers as ${got || 'nobody'}, expected ${status.identity_email}` : `Gmail answered HTTP ${res.status}` })
  } catch (err) {
    status.checks.push({ key: 'gmail', ok: false, detail: `Gmail could not be reached: ${err instanceof Error ? err.message : String(err)}` })
  }
  return status
}

/**
 * Whose mailbox a chat agent's email / calendar tools use for this person.
 *   - switch off, or a Private agent: the person's own (unchanged);
 *   - a Team agent: ONLY the agent's own identity, and only when it is connected
 *     as the expected address. Otherwise none (null): a member's personal mailbox
 *     is never read into a shared Team chat.
 */
export function agentMailboxUser(slug: string, userId: number): number | null {
  if (!multiplayerAgentsEnabled()) return userId
  const meta = getAgentMeta(slug)
  if (!meta || meta.visibility !== 'team') return userId
  const { identity_user_id: uid, identity_email: email } = identityRow(slug)
  if (typeof uid !== 'number' || !email) return null
  const conn = getForUser(uid)
  return conn && conn.google_email.toLowerCase() === email ? uid : null
}

/** The agent identity user whose mailbox a draft's connector names, or null (a person's own draft). */
export function identityDeliveryUser(slug: string, connectorId: string): number | null {
  if (!multiplayerAgentsEnabled()) return null
  const meta = getAgentMeta(slug)
  if (!meta || meta.visibility !== 'team') return null
  const { identity_user_id: uid, identity_email: email } = identityRow(slug)
  if (typeof uid !== 'number' || !email || connectorId !== `google:${email}`) return null
  return uid
}
