/**
 * GitHub access for a PR card, checked before EVERY spawn (obj 904732).
 *
 * Twelve your-org website cards (create_pr, worked as "cto", owned by Example
 * SEO) had no GitHub push access and no git identity. The start guard from
 * obj 902836 ran only in `startSession`, so follow-ups, card wakes, retries and
 * decision restarts respawned them through `sendFollowUp` 5 to 30 times each
 * (about $34) and every session ended asking the same question.
 *
 * This module answers ONE question for a card with `create_pr` whose project is
 * a GitHub repo: can a session of it push and commit? Causes, in order:
 *
 *   - `repo_not_linked`: the project is a GitHub repo linked to ANOTHER
 *     workspace, so the broker refuses it (`repo_out_of_scope`).
 *   - the broker's own refusal reason (`not_connected`, `bot_scope`,
 *     `no_grant`, `access_rule`, …): the same `githubSessionAccess` decision the
 *     spawn and `githubCredentialForCard` make. A Settings → Secrets `GH_TOKEN`
 *     the card holds counts as auth, as in the broker.
 *   - `push_denied` / `token_rejected` / `repo_not_visible`: the live push check
 *     (GitHub's own `permissions.push` for the repo) said no. The probe is wired
 *     by the HOST only (`setGithubPushProbe`), runs before a fresh start and on
 *     the card-access tick, and is cached; a network error is "unknown" and
 *     never blocks.
 *   - `no_git_identity`: GIT_IDENTITY would be `absent` (no per-user identity
 *     and no install fallback), so `git commit` fails.
 *
 * The enforcement (mark blocked, one decision per gap, unblock on the tick) is
 * in card-access-preflight.ts. Names and reasons only: no token is returned,
 * logged or stored by anything here.
 */
import type Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import { githubSessionAccess, resolveActingUserId, resolveFallbackGitIdentity } from './session-spawn-env.js'
import { getForUser } from './user-github-tokens.js'
import { resolveWriteWorkspace } from './workspaces.js'

/** objectives.blocked_reason while a card waits for GitHub access. */
export const GITHUB_BLOCKED_REASON = 'github-access'

export interface GithubTarget {
  /** owner/repo as linked (original case). */
  repo: string
  /** Linked to the card's own workspace (else the broker refuses it). */
  linked: boolean
}

export interface GithubCause {
  code: string
  text: string
}

export interface GithubAccessCheck {
  repo: string
  causes: GithubCause[]
  /** What provided auth when there is no cause: github:secret | github:connection. */
  supplied: string
}

/**
 * The GitHub repo a `create_pr` card pushes to. Linked to its own workspace,
 * else (linked = false) a repo of the same name linked only in another one.
 * Null = not a PR card, or its project is not a GitHub repo at all.
 */
export function cardGithubTarget(db: Database.Database, o: Pick<Objective, 'project' | 'workspace' | 'create_pr'>): GithubTarget | null {
  if (!o.create_pr || !o.project) return null
  try {
    const ws = resolveWriteWorkspace(o.workspace)
    const own = db
      .prepare("SELECT github FROM workspace_repos WHERE workspace = ? AND lower(name) = lower(?) AND github IS NOT NULL AND github != '' LIMIT 1")
      .get(ws, o.project) as { github: string } | undefined
    if (own) return { repo: own.github, linked: true }
    const other = db
      .prepare("SELECT github FROM workspace_repos WHERE lower(name) = lower(?) AND github IS NOT NULL AND github != '' ORDER BY id LIMIT 1")
      .get(o.project) as { github: string } | undefined
    return other ? { repo: other.github, linked: false } : null
  } catch {
    return null
  }
}

/** What GIT_IDENTITY buildSpawnEnv would give this card: user | install | absent. */
export function gitIdentityKindFor(o: Objective): 'user' | 'install' | 'absent' {
  try {
    const a = githubSessionAccess(o)
    if (a.state === 'connected') {
      const s = getForUser(a.ownerUserId)
      if (s?.github_login && s.github_email) return 'user'
    }
  } catch { /* fall through to the install identity */ }
  return resolveFallbackGitIdentity() ? 'install' : 'absent'
}

// ── the live push check ──────────────────────────────────────────────────────

/** true = may push, false = may not, null = could not tell (network, rate limit). */
export interface PushProbeResult {
  push: boolean | null
  /** push_denied | token_rejected | repo_not_visible when push is false. */
  code?: string
}

export type GithubPushProbe = (o: Objective, repo: string) => Promise<PushProbeResult>

let probe: GithubPushProbe | null = null
const PROBE_TTL_MS = 10 * 60_000
const cache = new Map<string, { at: number; result: PushProbeResult }>()

/** Host wiring (startCardAccessTick) and tests. Null = no live check (scratch, tests). */
export function setGithubPushProbe(p: GithubPushProbe | null): void {
  probe = p
  cache.clear()
}

function probeKey(o: Objective, repo: string): string {
  return `${String(repo).toLowerCase()}|u${resolveActingUserId(o) ?? 0}|${String(o.agent_context ?? '')}|${resolveWriteWorkspace(o.workspace)}`
}

/** Run the live check for this card's repo if the cached answer is old. Never throws. */
export async function refreshGithubPush(db: Database.Database, o: Objective, opts: { force?: boolean } = {}): Promise<void> {
  if (!probe) return
  const t = cardGithubTarget(db, o)
  if (!t || !t.linked) return
  const key = probeKey(o, t.repo)
  const hit = cache.get(key)
  if (!opts.force && hit && Date.now() - hit.at < PROBE_TTL_MS) return
  try {
    const result = await probe(o, t.repo)
    cache.set(key, { at: Date.now(), result })
  } catch {
    cache.set(key, { at: Date.now(), result: { push: null } })
  }
}

function cachedPush(o: Objective, repo: string): PushProbeResult | null {
  const hit = cache.get(probeKey(o, repo))
  if (!hit || Date.now() - hit.at >= PROBE_TTL_MS) return null
  return hit.result
}

const PUSH_TEXT: Record<string, string> = {
  push_denied: 'the GitHub login can read the repo but has no push permission on it',
  token_rejected: 'GitHub rejected the stored GitHub login (expired or revoked token)',
  repo_not_visible: 'the GitHub login cannot see this repo',
}

/**
 * The production probe: GitHub's own answer for the repo with the credential
 * the card's session would get (`githubCredentialForCard`, the broker path).
 * The token stays in this function; nothing is logged.
 */
export function productionGithubPushProbe(db: () => Database.Database): GithubPushProbe {
  return async (o, repo) => {
    const { githubCredentialForCard } = await import('./connector-broker.js')
    const cred = githubCredentialForCard(o, resolveActingUserId(o), repo, db())
    if (!cred.ok) return { push: null } // the sync check names the refusal itself
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 5_000)
    try {
      const res = await fetch(`https://api.github.com/repos/${cred.repo}`, {
        headers: { Authorization: `Bearer ${cred.token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'operation-kit-access-check' },
        signal: ctl.signal,
      })
      if (res.status === 401) return { push: false, code: 'token_rejected' }
      if (res.status === 404) return { push: false, code: 'repo_not_visible' }
      if (!res.ok) return { push: null }
      const body = (await res.json()) as { permissions?: { push?: boolean } }
      if (typeof body.permissions?.push !== 'boolean') return { push: null }
      return body.permissions.push ? { push: true } : { push: false, code: 'push_denied' }
    } catch {
      return { push: null }
    } finally {
      clearTimeout(timer)
    }
  }
}

// ── the check ────────────────────────────────────────────────────────────────

const AUTH_TEXT: Record<string, string> = {
  not_connected: 'the card owner has no GitHub connection (Settings → Connectors → GitHub)',
  no_owner: 'the card has no owner, so there is no GitHub connection to use',
  cross_user: 'the GitHub connection belongs to another person',
  key_connector: 'the agent key that filed the card is not allowed to use GitHub',
  delegated_card: 'the card was assigned by somebody else and the owner has not allowed GitHub on delegated work',
  access_rule: "the owner's GitHub \"Who can use it\" rule leaves out this agent or workspace",
  bot_scope: "GitHub is not on the connector list of the agent working this card",
  no_grant: "the owner's GitHub \"Who can use it\" rule does not name this agent",
}

/**
 * Can a session of this card push and commit? Null = the card needs no GitHub
 * (no create_pr, or its project is not a GitHub repo). Reads only; sync.
 */
export function checkGithubAccess(
  db: Database.Database,
  o: Objective,
  holds: (name: string) => boolean,
): GithubAccessCheck | null {
  const t = cardGithubTarget(db, o)
  if (!t) return null
  const causes: GithubCause[] = []
  let supplied = ''
  if (!t.linked) {
    causes.push({
      code: 'repo_not_linked',
      text: `${t.repo} is not linked to the ${resolveWriteWorkspace(o.workspace)} workspace (Settings → Workspaces → Repos & projects)`,
    })
  } else {
    let authed = false
    if (holds('GH_TOKEN') || holds('GITHUB_TOKEN')) {
      authed = true
      supplied = 'github:secret'
    } else {
      const a = githubSessionAccess(o)
      if (a.state === 'connected') {
        authed = true
        supplied = 'github:connection'
      } else {
        causes.push({ code: a.reason, text: AUTH_TEXT[a.reason] ?? a.reason })
      }
    }
    if (authed) {
      const live = cachedPush(o, t.repo)
      if (live?.push === false) {
        const code = live.code ?? 'push_denied'
        causes.push({ code, text: PUSH_TEXT[code] ?? code })
      }
    }
  }
  if (gitIdentityKindFor(o) === 'absent') {
    causes.push({
      code: 'no_git_identity',
      text: 'there is no git identity for commits (connect GitHub for the card owner, or set FALLBACK_GIT_NAME / FALLBACK_GIT_EMAIL in the install config)',
    })
  }
  return { repo: t.repo, causes, supplied: causes.length ? '' : supplied }
}
