/**
 * The `gh` runner a SERVER-side check uses for one card's PR (obj 902308).
 *
 * The CI-green gate and the status-claim guard shell `gh pr view` from the server
 * process. On an install with no server GitHub login (no `GH_TOKEN` in the server
 * env, no token in `/etc/gh/hosts.yml`) that `gh` died on "gh auth login", and the
 * gate failed OPEN: a merged PR closed its card without the gate ever reading
 * GitHub (card #902226, PR 1022, 2026-12-05). Card sessions were fine, because the
 * session broker runs their `gh` on the host with the card owner's connection.
 *
 * This hands the server-side check that SAME credential, for that card and that
 * repo only:
 *
 *   1. the server's own login when it has one (unchanged behaviour);
 *   2. else `brokerGithubCredential` — the exact resolver behind the session
 *      broker's `ran on host (connection)`: a Settings → Secrets `GH_TOKEN` the card
 *      may hold, else the card owner's GitHub connection, with the connector's
 *      "Who can use it" rule and the repo-linked-to-workspace check applied;
 *   3. else a runner that fails with a plain sentence naming the refusal code
 *      (never gh's raw "run gh auth login" text, never a token).
 *
 * Nothing new is stored: no token on disk, in a remote URL, in argv or in a log.
 * The token rides on the `gh` child's env only (`ghExecWithToken`, which scrubs it
 * from any error text).
 */
import type Database from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import type { ExecFn } from './ci-green-gate-decide.js'
import { defaultExec } from './ci-green-gate-github.js'
import { ghExecWithToken, serverGhLoginPresent } from './grant-merge-github-auth.js'
import { brokerGithubCredential, type BrokerCard, type GithubCredential } from './connector-broker.js'
import { resolveActingUserId } from './session-spawn-env.js'
import { resolveWriteWorkspace } from './workspaces.js'

export type CardGithubSource = 'server_env' | 'server_gh_login' | 'secret' | 'connection' | 'none'

export interface CardGithubExec {
  exec: ExecFn
  source: CardGithubSource
  /** Refusal code when `source === 'none'` (e.g. `github_not_connected`, `repo_out_of_scope`). */
  code?: string
}

export interface CardGithubExecDeps {
  env?: NodeJS.ProcessEnv
  serverGhLogin?: (env: NodeJS.ProcessEnv) => boolean
  credential?: (card: BrokerCard, repo: string, db: Database.Database) => GithubCredential
  tokenExec?: (token: string) => ExecFn
  serverExec?: ExecFn
}

/**
 * The server-side card context the broker resolver needs. Built from the LIVE row,
 * exactly as `resolveBrokerCard` does for a session token (owner = assignee, else
 * creator); a done card is fine here, the gate runs as a card closes.
 */
function serverCardFor(row: Objective): BrokerCard {
  const workspace = resolveWriteWorkspace(row.workspace)
  const ownerUserId = resolveActingUserId(row)
  return {
    objective: row,
    claims: { objectiveId: row.id, workspace, actingUserId: ownerUserId },
    ownerUserId,
    workspace,
  }
}

/** Never throws; never returns token material. */
export function cardGithubExec(
  db: Database.Database,
  objectiveId: number | null | undefined,
  repo: string,
  deps: CardGithubExecDeps = {},
): CardGithubExec {
  const env = deps.env ?? process.env
  const serverExec: ExecFn = deps.serverExec ?? ((file, args) => defaultExec(file, args))
  if (env.GH_TOKEN || env.GITHUB_TOKEN) return { exec: serverExec, source: 'server_env' }
  if ((deps.serverGhLogin ?? serverGhLoginPresent)(env)) return { exec: serverExec, source: 'server_gh_login' }

  let code = 'card_unknown'
  try {
    const row = objectiveId != null
      ? (db.prepare('SELECT * FROM objectives WHERE id = ?').get(objectiveId) as Objective | undefined)
      : undefined
    if (row) {
      const cred = (deps.credential ?? ((c, r, d) => brokerGithubCredential(c, r, d)))(serverCardFor(row), repo, db)
      if (cred.ok) {
        const tokenExec = deps.tokenExec ?? ((t: string) => ghExecWithToken(t, env))
        return { exec: tokenExec(cred.token), source: cred.source }
      }
      code = cred.code
    }
  } catch {
    code = 'credential_lookup_failed'
  }
  const message = `No GitHub credential for ${repo} on the server or card #${objectiveId ?? '?'} (${code}).`
  return { exec: async () => { throw new Error(message) }, source: 'none', code }
}
