/**
 * A Team agent's own GitHub identity, option A: a dedicated machine account
 * (obj 903028, multiplayer phase 8, spec §9.2 A).
 *
 * A person makes a GitHub account for the agent (for example `example-ai-bot`),
 * invites it to only the repos it needs, and pastes a fine-grained token for it
 * on the agent's Identity tab. The token is stored in `user_github_tokens` for the
 * agent's identity user (`kind = 'agent'`, phase 6), with the same validation,
 * encryption and masking as a person's own token. Nothing here changes a person's
 * token or which credential a card uses: cards keep their owner's connection
 * until the follow-up that runs Team-agent cards on the agent identity.
 *
 * Refused before anything is stored:
 *   - switch off, or not a Team agent;
 *   - the token's login is not the login the person said to expect;
 *   - the login is already a PERSON's linked GitHub account (an agent never
 *     commits as a teammate) or another agent's.
 * Every change is an `agent_audit_log` row (login only, never the token).
 * Option B, a GitHub App, is `agent-github-app.ts`; it shares this status.
 */
import type { AgentGithubIdentityStatus } from '@operationkit/shared'
import { getDb } from '../../db/index.js'
import {
  deleteForUser,
  getDecryptedForUser,
  getForUser,
  githubApiGet,
  upsert,
  validatePat,
} from '../user-github-tokens.js'
import { AgentAccessError, getAgentMeta, multiplayerAgentsEnabled, recordAgentAudit } from './agent-access.js'
import { ensureIdentityUser, identityRow } from './agent-identity.js'
import { agentGithubAppInfo, checkAgentGithubApp } from './agent-github-app.js'

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
/** At most this many repo names come back from a check. */
export const GITHUB_REPO_LIST_CAP = 50

export type AgentGithubStatus = AgentGithubIdentityStatus

function refuse(code: string, text: string, status = 400): never {
  throw new AgentAccessError(code, text, status)
}

function requireTeam(slug: string): void {
  if (!multiplayerAgentsEnabled()) refuse('multiplayer_disabled', 'Team agents are not switched on for this install yet.', 409)
  const meta = getAgentMeta(slug)
  if (!meta || meta.visibility !== 'team') refuse('not_team', 'Only a Team agent has a GitHub identity of its own. A Private agent uses its owner\'s account.')
}

function identityUid(slug: string): number | null {
  const uid = identityRow(slug).identity_user_id
  return typeof uid === 'number' ? uid : null
}

/** What the Identity tab shows for GitHub. Login and last 4 only, never the token. */
export function agentGithubStatus(slug: string): AgentGithubStatus {
  const uid = identityUid(slug)
  const t = uid === null ? null : getForUser(uid)
  const app = t && t.token_type === 'app' ? agentGithubAppInfo(slug) : null
  return {
    connected: !!t,
    kind: !t ? null : t.token_type === 'app' ? 'app' : 'pat',
    app_id: app?.app_id ?? null,
    installed: app ? !!app.installation_id : !!t,
    login: t?.github_login ?? null,
    email: t?.github_email ?? null,
    token_type: t?.token_type ?? null,
    last4: t?.token_last4 ?? null,
    last_validated_at: t?.last_validated_at ?? null,
    repos: null,
    expires_at: null,
    checks: [{
      key: 'github',
      ok: t ? true : null,
      detail: t ? `Commits as ${t.github_login} <${t.github_email}>` : 'No GitHub account yet',
    }],
  }
}

/** Who already uses this GitHub login: a person, another agent, or nobody. */
function loginTakenBy(login: string, ownUid: number | null): 'person' | 'agent' | null {
  const rows = getDb().prepare(
    `SELECT t.user_id, COALESCE(u.kind, 'person') AS kind
       FROM user_github_tokens t LEFT JOIN users u ON u.id = t.user_id
      WHERE lower(t.github_login) = lower(?)`,
  ).all(login) as Array<{ user_id: number; kind: string }>
  for (const r of rows) {
    if (r.user_id === ownUid) continue
    return r.kind === 'agent' ? 'agent' : 'person'
  }
  return null
}

/**
 * Save the agent's GitHub token. `expectedLogin` (optional) is the machine
 * account the person meant: a token for any other account is refused, so a
 * person's own token pasted by mistake never becomes the agent's.
 */
export async function setAgentGithubToken(slug: string, rawToken: unknown, rawExpected: unknown, actorUserId: number): Promise<AgentGithubStatus> {
  requireTeam(slug)
  const token = typeof rawToken === 'string' ? rawToken.trim() : ''
  if (!token) refuse('token_required', 'Paste the machine account\'s GitHub token.')
  const expected = typeof rawExpected === 'string' && rawExpected.trim() ? rawExpected.trim().replace(/^@/, '') : null
  if (expected !== null && !LOGIN_RE.test(expected)) refuse('bad_login', 'That is not a GitHub username.')
  const result = await validatePat(token)
  if (!result.ok) {
    recordAgentAudit({ slug, event: 'identity_failed', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { step: 'github', reason: 'invalid_token' } })
    refuse('github_rejected', result.error)
  }
  const login = result.data.login
  if (expected !== null && login.toLowerCase() !== expected.toLowerCase()) {
    recordAgentAudit({ slug, event: 'identity_failed', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { step: 'github', expected, signed_in_as: login } })
    refuse('wrong_account', `This token is for ${login}, expected ${expected}. Make the token while signed in to GitHub as ${expected}.`)
  }
  const taken = loginTakenBy(login, identityUid(slug))
  if (taken === 'person') refuse('login_is_a_person', `${login} is a person's own GitHub account here. Give the agent a machine account of its own.`)
  if (taken === 'agent') refuse('login_used_by_agent', `${login} is already another agent's GitHub account.`)
  const uid = ensureIdentityUser(slug)
  const before = getForUser(uid)?.github_login ?? null
  upsert(uid, {
    rawToken: token,
    login,
    githubUserId: result.data.id,
    email: result.data.email,
    scopes: result.data.scopes,
    tokenType: result.data.type,
  })
  // A token replaces an earlier GitHub App identity: drop the app's id and installation with it.
  getDb().prepare('UPDATE user_github_tokens SET app_id = NULL, installation_id = NULL WHERE user_id = ?').run(uid)
  recordAgentAudit({ slug, event: 'identity_connected', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { step: 'github', login, replaced: before } })
  return agentGithubStatus(slug)
}

/**
 * Forget the agent's GitHub token or app key. The machine account itself is the
 * person's to delete on GitHub. Deliberately NOT Team-only (obj 903324, review F1):
 * an agent made Private again must still be able to take its stored credential out.
 */
export function removeAgentGithub(slug: string, actorUserId: number): AgentGithubStatus {
  if (!multiplayerAgentsEnabled()) refuse('multiplayer_disabled', 'Team agents are not switched on for this install yet.', 409)
  const uid = identityUid(slug)
  const login = uid === null ? null : getForUser(uid)?.github_login ?? null
  const removed = uid === null ? false : deleteForUser(uid)
  recordAgentAudit({ slug, event: 'identity_changed', actor_user_id: actorUserId, actor_kind: 'person', via: 'web', detail: { step: 'github_removed', login, removed } })
  return agentGithubStatus(slug)
}

/**
 * Live checks: GitHub still answers as the stored login, which repos the token
 * reaches (names only, capped), and when a fine-grained token expires.
 */
export async function checkAgentGithub(slug: string): Promise<AgentGithubStatus> {
  requireTeam(slug)
  const status = agentGithubStatus(slug)
  const uid = identityUid(slug)
  if (uid === null || !status.connected) return status
  if (status.kind === 'app') return checkAgentGithubApp(slug, status, GITHUB_REPO_LIST_CAP)
  const token = getDecryptedForUser(uid, { kind: 'user', userId: uid })
  if (!token) {
    status.checks.push({ key: 'github_login', ok: false, detail: 'The stored token could not be read. Paste it again.' })
    return status
  }
  try {
    const me = await githubApiGet(token, '/user')
    const body = me.ok ? await me.json().catch(() => null) as { login?: string } | null : null
    const got = body?.login ?? null
    status.checks.push(me.ok && got && got.toLowerCase() === status.login!.toLowerCase()
      ? { key: 'github_login', ok: true, detail: `GitHub answers as ${got}` }
      : { key: 'github_login', ok: false, detail: me.ok ? `GitHub answers as ${got ?? 'nobody'}, expected ${status.login}` : `GitHub answered HTTP ${me.status}` })
    const exp = me.headers.get('github-authentication-token-expiration')
    if (exp) {
      status.expires_at = exp
      const days = (Date.parse(exp.replace(' UTC', 'Z').replace(' ', 'T')) - Date.now()) / 86_400_000
      status.checks.push(Number.isFinite(days) && days < 14
        ? { key: 'github_expiry', ok: false, detail: `Token expires ${exp}: make a new one soon` }
        : { key: 'github_expiry', ok: true, detail: `Token expires ${exp}` })
    }
    if (!me.ok) return status
    const res = await githubApiGet(token, `/user/repos?per_page=${GITHUB_REPO_LIST_CAP}&sort=full_name`)
    const list = res.ok ? await res.json().catch(() => null) as Array<{ full_name?: string }> | null : null
    if (res.ok && Array.isArray(list)) {
      status.repos = list.map(r => r.full_name).filter((n): n is string => typeof n === 'string').slice(0, GITHUB_REPO_LIST_CAP)
      status.checks.push(status.repos.length > 0
        ? { key: 'github_repos', ok: true, detail: `Reaches ${status.repos.length}${status.repos.length >= GITHUB_REPO_LIST_CAP ? '+' : ''} repos` }
        : { key: 'github_repos', ok: false, detail: 'The token reaches no repos. Invite the account to a repo, or widen the token.' })
    } else {
      status.checks.push({ key: 'github_repos', ok: false, detail: `GitHub answered HTTP ${res.status} for the repo list` })
    }
  } catch (err) {
    status.checks.push({ key: 'github_login', ok: false, detail: `GitHub could not be reached: ${err instanceof Error ? err.message : String(err)}` })
  }
  return status
}
