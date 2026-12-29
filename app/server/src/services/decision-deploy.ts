/**
 * obj 902838 — an approved deploy decision actually starts the deploy.
 *
 * The bug (decision #484, 2026-12-10): Operator chose "Deploy now" on #482 at 6:39pm
 * ET. The decision had been raised by an Operation Kit Dev WAKE, which said it
 * would deploy "on its next wake", but a wake has no deploy tool
 * (`dev_deploy` only opens for an admin typing in the browser chat), so nothing
 * ran until a person typed it two hours later.
 *
 * Now, when a person answers a decision with a "Deploy now" option, the SERVER
 * queues the deploy itself through the one existing path: `requestDevDeploy`
 * (services/dev-ops/deploy.ts), which writes
 * `<data>/delivery-loop/deploy-request.json` for the host deploy watcher
 * (PR 1139 / obj 902740). It does not matter which session, wake or chat raised
 * the decision. Nothing new is privileged: the request is an ordinary started
 * admin Dev deploy row, which the watcher re-checks against
 * `/api/internal/delivery-loop/host-status` before it runs anything, and the
 * settled outcome is posted back to the loop and the Dev chat by
 * `notifyDeploySettled` (obj 902811).
 *
 * Who may start one this way — the same person `devOpsGate` admits in chat:
 *  - an install ADMIN,
 *  - who answered in the browser (an agent key answering with `board:decide` is
 *    not a deploy approval here; it keeps the old "type deploy in chat" path),
 *  - with the Operation Kit Dev operator switch on.
 *
 * No duplicates: one deploy per decision (`dev_ops_deploys.decision_id` has a
 * partial UNIQUE index, and `requestDevDeploy` checks it first), one deploy at a
 * time (`deploy_running`), the two-minute cooldown, and the watcher's own rate
 * limit. Anything that stops a queue is stated plainly in the outcome — except
 * an install with no server deploy path at all (no host config, no watcher
 * installed), which keeps the old chat / card path.
 *
 * HOST_RUNNER and client.conf are never read or written here.
 */
import type Database from 'better-sqlite3'
import {
  DENY_CHOICE,
  OWN_ANSWER_CHOICE,
  optionChatActions,
  optionFor,
  type DecisionView,
} from '@operationkit/shared'
import { requestDevDeploy, type DeployStartResult } from './dev-ops/deploy.js'
import { DEV_OPS_BOT_SLUG, getDevOpsSwitch } from './dev-ops/switch.js'

/** A deploy-now option must not be one that defers the deploy ("Deploy tomorrow", "Deploy after #812 merges"). */
const DEFERRED = /\b(?:later|tomorrow|tonight|next\s+(?:week|wake|window|run)|after|once|when|wait|hold|schedule[ds]?|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i

/**
 * True when the chosen option of an ANSWERED decision asks for a deploy now:
 * it names a deploy (the same classifier as the chat-only rule,
 * `optionChatActions`), names no merge (a merge must run first and stays a chat
 * action), and does not defer it. A deny or an own answer is never one.
 */
export function isDeployNowAnswer(decision: Pick<DecisionView, 'briefing' | 'chosen'>): boolean {
  const chosen = decision.chosen
  if (!chosen || chosen === DENY_CHOICE || chosen === OWN_ANSWER_CHOICE) return false
  const opt = optionFor(decision.briefing, chosen)
  if (!opt) return false
  const acts = optionChatActions(opt)
  if (acts.length !== 1 || acts[0] !== 'deploy') return false
  return !DEFERRED.test(String(opt.label ?? ''))
}

/** Refusals that mean this install has no server deploy path; the caller keeps its old path. */
const NO_DEPLOY_PATH = new Set<string>(['host_config', 'watcher_missing'])

export type DecisionDeployResult =
  | { kind: 'queued'; deployId: number; message: string }
  | { kind: 'refused'; code: string; message: string; deployId?: number }

export interface DecisionDeployDeps {
  /** Defaults to the real `requestDevDeploy`. */
  request?: typeof requestDevDeploy
  /** Defaults to the Operation Kit Dev operator switch. */
  devOpsOn?: () => boolean
  now?: () => number
}

function loopIdFor(db: Database.Database, decision: DecisionView): number | null {
  if (decision.loop_id != null) return decision.loop_id
  if (decision.objective_id == null) return null
  try {
    const row = db.prepare('SELECT loop_id FROM loop_cards WHERE objective_id = ?').get(decision.objective_id) as { loop_id: number } | undefined
    return row?.loop_id ?? null
  } catch {
    return null
  }
}

/** Plain words for a refusal code (the deploy service's own message is kept after it). */
function refusalMessage(r: DeployStartResult): string {
  return r.message.replace(/\s+/g, ' ').trim().slice(0, 300)
}

/**
 * Queue the deploy a "Deploy now" answer asked for. Returns null when this
 * answer is not one the server acts on (not a deploy-now option, not an admin,
 * not in the browser) — the caller then keeps its old path. Never throws.
 */
export function queueDeployForDecision(
  db: Database.Database,
  decision: DecisionView,
  p: { userId: number | null | undefined; viaKey: boolean },
  deps: DecisionDeployDeps = {},
): DecisionDeployResult | null {
  if (!isDeployNowAnswer(decision)) return null
  if (p.viaKey || p.userId == null) return null
  let user: { id: number; username: string; role: string } | undefined
  try {
    user = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(p.userId) as typeof user
  } catch {
    user = undefined
  }
  if (!user || user.role !== 'admin') return null
  const on = deps.devOpsOn ?? (() => getDevOpsSwitch(DEV_OPS_BOT_SLUG).enabled)
  if (!on()) {
    return { kind: 'refused', code: 'switch_off', message: 'the Operation Kit Dev operator switch is off (Agents → Operation Kit Dev → Settings)' }
  }
  const request = deps.request ?? requestDevDeploy
  let r: DeployStartResult
  try {
    r = request(
      { userId: user.id, username: user.username, botSlug: DEV_OPS_BOT_SLUG },
      `Deploy now, decision #${decision.id}${decision.objective_id != null ? ` on card #${decision.objective_id}` : ''}`,
      deps.now ?? Date.now,
      { origin: { workspace: decision.workspace ?? null, loopId: loopIdFor(db, decision) }, decisionId: decision.id },
    )
  } catch (err) {
    return { kind: 'refused', code: 'error', message: `the deploy request failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}` }
  }
  if (r.ok && r.code === 'started' && r.deploy_id != null) return { kind: 'queued', deployId: r.deploy_id, message: r.message }
  // No deploy path on this install at all (no host config, no watcher installed):
  // keep the old behaviour (the chat line / card restart) rather than a dead end.
  if (NO_DEPLOY_PATH.has(r.code)) return null
  return { kind: 'refused', code: r.code, message: refusalMessage(r), deployId: r.deploy_id }
}

/**
 * The one line posted in the chat of the bot that raised the decision, so a
 * wake or chat that asked never has to promise a deploy itself. Best effort.
 */
export function postDeployQueuedToBotChat(
  db: Database.Database,
  decision: DecisionView,
  userId: number,
  result: DecisionDeployResult,
  notify?: (userId: number, slug: string) => void,
): void {
  const slug = decision.agent_slug?.trim()
  if (!slug) return
  const text = result.kind === 'queued'
    ? `The server queued deploy #${result.deployId} from your answer to decision #${decision.id}. The host deploy watcher runs it (backup first, automatic rollback if verify fails); the result is posted back when it finishes.`
    : `Decision #${decision.id}: the server could not queue the deploy: ${result.message}. Nothing was deployed.`
  try {
    db.prepare("INSERT INTO agent_chat_messages (user_id, agent_slug, role, content, meta) VALUES (?, ?, 'assistant', ?, ?)").run(
      userId,
      slug,
      text,
      JSON.stringify({ kind: 'decision_deploy', decision_id: decision.id, objective_id: decision.objective_id, result: result.kind, deploy_id: 'deployId' in result ? result.deployId ?? null : null }),
    )
    notify?.(userId, slug)
  } catch (err) {
    console.warn(`[decision-deploy] could not post decision ${decision.id} to ${slug}'s chat:`, err instanceof Error ? err.message : String(err))
  }
}
