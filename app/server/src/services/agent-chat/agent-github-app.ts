/**
 * A Team agent's own GitHub identity, option B: a GitHub App made with the
 * manifest flow, so the agent commits as `<app>[bot]` with short-lived tokens and
 * no seat (obj 903028, multiplayer phase 8, spec §9.2 B).
 *
 *   1. `startAgentGithubApp(slug, org)` returns the GitHub "new app" URL and the
 *      manifest the browser POSTs there (name, permissions, our callback URLs, no
 *      webhook). A signed state names the agent and the person.
 *   2. GitHub sends the browser back (via `APP_CREATED_PATH`, then the Identity tab);
 *      `finishAgentGithubAppCreate` exchanges the one-time code
 *      (`POST /app-manifests/{code}/conversions`) and stores the app id and its
 *      private key ENCRYPTED for the agent's identity user (`user_github_tokens`,
 *      `token_type = 'app'`). The key never leaves the server.
 *   3. The browser goes on to the app's install page; GitHub sends it back to
 *      `APP_INSTALLED_PATH` the same way; `finishAgentGithubAppInstall` checks
 *      with the app's own JWT that the installation is this app's, then stores it.
 *   4. `mintAgentInstallationToken(slug)` mints a one-hour installation token
 *      (server only; used by the checks today, by agent card work in the follow-up).
 *
 * Refused while the switch is off, for a Private agent, without a public URL for
 * this install, and when the state does not match the agent and the person.
 */
import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import type { AgentGithubIdentityStatus } from '@operationkit/shared'
import { getDb } from '../../db/index.js'
import { getJwtSecret } from '../../middleware/auth.js'
import { resolvePublicBaseUrl } from '../../lib/public-url.js'
import { decryptField, encryptField } from '../crypto.js'
import { githubApi } from '../user-github-tokens.js'
import { AgentAccessError, agentLevel, getAgentMeta, levelAtLeast, multiplayerAgentsEnabled, recordAgentAudit } from './agent-access.js'
import { ensureIdentityUser, identityRow } from './agent-identity.js'

const ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const STATE_AUDIENCE = 'cc-agent-github-app'
/**
 * Where GitHub sends the browser back. The session cookie is SameSite=Strict, so it
 * does not come along on that hop: these public routes (`routes/agent-github-app-return.ts`)
 * only check the state's signature and forward to the agent's Identity tab, which
 * finishes the step with the person's own session (`finishAgentGithubAppCreate` /
 * `finishAgentGithubAppInstall`).
 */
export const APP_CREATED_PATH = '/api/agent-github-app/created'
export const APP_INSTALLED_PATH = '/api/agent-github-app/installed'

/** The agent a state names, signature and expiry checked, person NOT yet checked (the bounce only). */
export function agentOfAppState(state: unknown): string | null {
  try {
    const s = jwt.verify(String(state ?? ''), getJwtSecret(), { audience: STATE_AUDIENCE }) as AppState
    return typeof s.slug === 'string' && /^[a-z0-9-]+$/.test(s.slug) ? s.slug : null
  } catch {
    return null
  }
}

function refuse(code: string, text: string, status = 400): never {
  throw new AgentAccessError(code, text, status)
}

function requireTeam(slug: string): void {
  if (!multiplayerAgentsEnabled()) refuse('multiplayer_disabled', 'Team agents are not switched on for this install yet.', 409)
  const meta = getAgentMeta(slug)
  if (!meta || meta.visibility !== 'team') refuse('not_team', 'Only a Team agent has a GitHub identity of its own.')
}

interface AppState { slug: string; uid: number; org: string; n: string }

export function signAppState(slug: string, uid: number, org: string): string {
  return jwt.sign({ slug, uid, org, n: crypto.randomBytes(8).toString('hex') } satisfies AppState, getJwtSecret(), { expiresIn: '30m', audience: STATE_AUDIENCE })
}

/** The state is valid, names this person, and the person may still set up this agent. */
export function readAppState(state: unknown, uid: number, slug: string): AppState {
  let s: AppState
  try {
    s = jwt.verify(String(state ?? ''), getJwtSecret(), { audience: STATE_AUDIENCE }) as AppState
  } catch {
    refuse('bad_state', 'That GitHub link has expired. Start again from the agent\'s Identity tab.')
  }
  if (s.uid !== uid) refuse('bad_state', 'That GitHub link was started by someone else.')
  if (s.slug !== slug) refuse('bad_state', 'That GitHub link is for another agent.')
  requireTeam(s.slug)
  if (!levelAtLeast(agentLevel(s.slug, uid), 'manager')) refuse('not_found', 'No such agent', 404)
  return s
}

/** The app name GitHub will show: `<org>-<agent>`, at most 34 characters. */
export function appNameFor(org: string, slug: string): string {
  return `${org}-${slug}`.slice(0, 34).replace(/-+$/, '')
}

export interface AppManifestStart { post_url: string; manifest: Record<string, unknown> }

/** Step 1: what the browser POSTs to GitHub (form field `manifest`). */
export function startAgentGithubApp(slug: string, rawOrg: unknown, uid: number): AppManifestStart {
  requireTeam(slug)
  const org = typeof rawOrg === 'string' ? rawOrg.trim() : ''
  if (!ORG_RE.test(org)) refuse('bad_org', 'Enter the GitHub organisation the app belongs to.')
  const base = resolvePublicBaseUrl()
  if (!base || /localhost|127\.0\.0\.1/.test(base)) refuse('no_public_url', 'This install has no public address, so GitHub cannot send you back here.', 503)
  const state = signAppState(slug, uid, org)
  const manifest = {
    name: appNameFor(org, slug),
    url: base,
    redirect_url: `${base}${APP_CREATED_PATH}`,
    setup_url: `${base}${APP_INSTALLED_PATH}`,
    setup_on_update: true,
    public: false,
    hook_attributes: { url: `${base}/api/webhooks/github`, active: false },
    default_permissions: { contents: 'write', pull_requests: 'write', issues: 'write', metadata: 'read' },
    default_events: [],
  }
  return {
    post_url: `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new?state=${encodeURIComponent(state)}`,
    manifest,
  }
}

interface Conversion { id?: number; slug?: string; pem?: string; html_url?: string; owner?: { login?: string } }

/** Step 2: exchange the code, store the app. Returns where the browser goes next (the install page). */
export async function finishAgentGithubAppCreate(slug: string, code: unknown, state: unknown, uid: number): Promise<{ slug: string; install_url: string }> {
  const s = readAppState(state, uid, slug)
  const c = typeof code === 'string' ? code.trim() : ''
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(c)) refuse('bad_code', 'GitHub did not send a code back.')
  const res = await githubApi(`/app-manifests/${encodeURIComponent(c)}/conversions`, { method: 'POST' })
  const body = res.ok ? await res.json().catch(() => null) as Conversion | null : null
  if (!res.ok || !body || typeof body.id !== 'number' || typeof body.slug !== 'string' || typeof body.pem !== 'string' || !body.pem.includes('PRIVATE KEY')) {
    recordAgentAudit({ slug: s.slug, event: 'identity_failed', actor_user_id: uid, actor_kind: 'person', via: 'web', detail: { step: 'github_app', status: res.status } })
    refuse('github_rejected', `GitHub would not finish making the app (HTTP ${res.status}). Start again.`, 502)
  }
  const appSlug = body.slug
  const login = `${appSlug}[bot]`
  // The bot user's id builds the noreply address GitHub credits commits to.
  let botId: number | null = null
  try {
    const u = await githubApi(`/users/${encodeURIComponent(login)}`)
    const ub = u.ok ? await u.json().catch(() => null) as { id?: number } | null : null
    botId = typeof ub?.id === 'number' ? ub.id : null
  } catch { botId = null }
  const email = botId !== null ? `${botId}+${login}@users.noreply.github.com` : `${login}@users.noreply.github.com`
  const identityUid = ensureIdentityUser(s.slug)
  const appId = String(body.id)
  getDb().prepare(
    `INSERT INTO user_github_tokens
       (user_id, token_encrypted, token_last4, github_login, github_user_id, github_email, scopes, token_type, app_id, installation_id, last_validated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, 'app', ?, NULL, datetime('now'))
     ON CONFLICT(user_id) DO UPDATE SET
       token_encrypted = excluded.token_encrypted, token_last4 = excluded.token_last4,
       github_login = excluded.github_login, github_user_id = excluded.github_user_id,
       github_email = excluded.github_email, scopes = NULL, token_type = 'app',
       app_id = excluded.app_id, installation_id = NULL, last_validated_at = datetime('now')`,
  ).run(identityUid, encryptField(body.pem), appId.slice(-4), login, botId, email, appId)
  recordAgentAudit({ slug: s.slug, event: 'identity_connected', actor_user_id: uid, actor_kind: 'person', via: 'web', detail: { step: 'github_app', app_id: appId, login, org: s.org } })
  const html = typeof body.html_url === 'string' && body.html_url.startsWith('https://github.com/') ? body.html_url : `https://github.com/apps/${encodeURIComponent(appSlug)}`
  return { slug: s.slug, install_url: `${html}/installations/new?state=${encodeURIComponent(signAppState(s.slug, uid, s.org))}` }
}

interface AppRow { user_id: number; token_encrypted: string; app_id: string | null; installation_id: string | null; github_login: string }

function appRow(slug: string): AppRow | null {
  const uid = identityRow(slug).identity_user_id
  if (typeof uid !== 'number') return null
  const r = getDb().prepare(
    "SELECT user_id, token_encrypted, app_id, installation_id, github_login FROM user_github_tokens WHERE user_id = ? AND token_type = 'app'",
  ).get(uid) as AppRow | undefined
  return r && r.app_id ? r : null
}

/** The app's own JWT (RS256, 9 minutes, backdated 60 s for clock skew). Server only. */
function appJwt(row: AppRow): string {
  const now = Math.floor(Date.now() / 1000)
  return jwt.sign({ iat: now - 60, exp: now + 540, iss: row.app_id }, decryptField(row.token_encrypted), { algorithm: 'RS256' })
}

/** Step 3: the installation GitHub sent back must be this app's own. */
export async function finishAgentGithubAppInstall(slug: string, installationId: unknown, state: unknown, uid: number): Promise<{ slug: string }> {
  const s = readAppState(state, uid, slug)
  const id = typeof installationId === 'string' && /^\d{1,20}$/.test(installationId) ? installationId : null
  if (!id) refuse('bad_installation', 'GitHub did not say which installation was made.')
  const row = appRow(s.slug)
  if (!row) refuse('no_app', 'Make the GitHub App first.')
  const res = await githubApi(`/app/installations/${id}`, { token: appJwt(row) })
  const body = res.ok ? await res.json().catch(() => null) as { id?: number; app_id?: number } | null : null
  if (!res.ok || !body || String(body.app_id) !== row.app_id) {
    recordAgentAudit({ slug: s.slug, event: 'identity_failed', actor_user_id: uid, actor_kind: 'person', via: 'web', detail: { step: 'github_app_install', installation_id: id, status: res.status } })
    refuse('wrong_installation', 'That installation is not this agent\'s app.', 400)
  }
  getDb().prepare('UPDATE user_github_tokens SET installation_id = ?, last_validated_at = datetime(\'now\') WHERE user_id = ?').run(id, row.user_id)
  recordAgentAudit({ slug: s.slug, event: 'identity_connected', actor_user_id: uid, actor_kind: 'person', via: 'web', detail: { step: 'github_app_install', installation_id: id } })
  return { slug: s.slug }
}

/** A one-hour installation token for the agent's app, or null (none installed). Server only; never returned by a route. */
export async function mintAgentInstallationToken(slug: string): Promise<string | null> {
  if (!multiplayerAgentsEnabled()) return null
  const row = appRow(slug)
  if (!row || !row.installation_id) return null
  const res = await githubApi(`/app/installations/${row.installation_id}/access_tokens`, { token: appJwt(row), method: 'POST' })
  const body = res.ok ? await res.json().catch(() => null) as { token?: string } | null : null
  return typeof body?.token === 'string' ? body.token : null
}

/** The app id and installation, for the status. */
export function agentGithubAppInfo(slug: string): { app_id: string; installation_id: string | null } | null {
  const row = appRow(slug)
  return row ? { app_id: row.app_id!, installation_id: row.installation_id } : null
}

/** Live checks for an app identity: installed, and which repos it reaches (names only). */
export async function checkAgentGithubApp(slug: string, status: AgentGithubIdentityStatus, cap: number): Promise<AgentGithubIdentityStatus> {
  const row = appRow(slug)
  if (!row) return status
  if (!row.installation_id) {
    status.checks.push({ key: 'github_repos', ok: false, detail: 'The app is made but not installed yet. Install it on the repos it needs.' })
    return status
  }
  let token: string | null = null
  try { token = await mintAgentInstallationToken(slug) } catch { token = null }
  if (!token) {
    status.checks.push({ key: 'github_login', ok: false, detail: 'GitHub would not give the app a token. Is it still installed?' })
    return status
  }
  status.checks.push({ key: 'github_login', ok: true, detail: `GitHub gives ${row.github_login} a token` })
  const res = await githubApi(`/installation/repositories?per_page=${cap}`, { token })
  const body = res.ok ? await res.json().catch(() => null) as { repositories?: Array<{ full_name?: string }> } | null : null
  if (res.ok && Array.isArray(body?.repositories)) {
    status.repos = body!.repositories!.map(r => r.full_name).filter((n): n is string => typeof n === 'string').slice(0, cap)
    status.checks.push(status.repos.length > 0
      ? { key: 'github_repos', ok: true, detail: `Installed on ${status.repos.length} repos` }
      : { key: 'github_repos', ok: false, detail: 'The app is installed on no repos.' })
  } else {
    status.checks.push({ key: 'github_repos', ok: false, detail: `GitHub answered HTTP ${res.status} for the repo list` })
  }
  return status
}
