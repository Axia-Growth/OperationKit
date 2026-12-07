/**
 * The runner half of the grant-approved merge (obj 901231). The rules live in
 * services/grant-merge.ts; this file runs them for one card message, then
 * moves the card to done through the same PATCH handler a click uses
 * (`runStatusChange`) so every completion gate still applies, and writes the
 * audit trail: a `delegation_audit` row for the grant use (or the refusal) and
 * a `decision` line on the card naming the merge.
 *
 * Moved from routes/grant-merge-route.ts (obj 902489, audit F25) so the chat
 * tool and the standing-merge sweep never import a route module. It is kept
 * apart from services/grant-merge.ts on purpose: that rule module is imported
 * statically by the merge/close services, and this runner pulls in the status
 * machine (session manager), which standing-merge loads lazily.
 */
import type { Objective } from '@operationkit/shared'
import { getDb } from '../db/index.js'
import type { AuthRequest } from '../middleware/auth.js'
import { writeDelegationAudit, type DelegationDecision } from './delegated-approvals.js'
import { mergeUnderGrant } from './grant-merge.js'
import { runStatusChange } from './objectives-status-service.js'
import { logActivity } from './activity-log.js'
import { cardOwnerBot, ownerHasSlug } from './bots/card-owner.js'
import { listBots, registryKey } from './bots/bot-registry.js'

type Allowed = Extract<DelegationDecision, { kind: 'allowed' }>

/**
 * obj 901389: a grant merge is never a deploy. The card line and the bot's chat
 * line (the chat tool returns this same line) say so, and name a schema /
 * migration change when the PR carries one.
 */
export function notLiveSentence(migrationPaths: string[] | null): string {
  const base = 'Merged, not live until deployed: the owner deploys.'
  if (migrationPaths == null) return `${base} (Could not read the PR's files to check for a database migration.)`
  if (migrationPaths.length === 0) return base
  const shown = migrationPaths.slice(0, 3).join(', ') + (migrationPaths.length > 3 ? `, +${migrationPaths.length - 3} more` : '')
  return `${base} ⚠ Database migration: this PR changes ${shown}.`
}

/**
 * obj 902378 — the agent-key door merges only the bot's OWN card, the same rule
 * chat (`grant-merge-tool.ts`) and standing merge (`standing-merge.ts`) apply
 * through `botMayActOnOwnCard`. The grant names a bot (`d.bot`: a registry id,
 * or an installed chat bot's automatic id); the card's owner comes from the one
 * rule, `cardOwnerBot`. A registered owner must be that same registry bot; an
 * owner with no registry id must answer to one of the bot's chat slugs
 * (`chatSlugsFor` resolves them for a bot the registry does not list).
 * Null = own card; otherwise the refusal (nothing merged, GitHub never called).
 */
export function agentKeyMergeOwnCardRefusal(
  card: Pick<Objective, 'id' | 'workspace' | 'owner_bot' | 'agent_context'>,
  d: Pick<Allowed, 'bot' | 'grantId'>,
  message: string,
  key: { id: number | null; label: string },
  actor: string,
  chatSlugsFor: (botId: string) => string[] = () => [],
): { status: number; body: Record<string, unknown> } | null {
  const db = getDb()
  const owner = cardOwnerBot({ id: card.id, owner_bot: card.owner_bot ?? null, agent_context: card.agent_context ?? null }, db)
  const want = registryKey(d.bot)
  let own = false
  if (owner?.botId) {
    own = registryKey(owner.botId) === want
  } else if (owner) {
    let slugs: string[] = []
    try { slugs = listBots(db).find(b => registryKey(b.id) === want)?.agent_slugs ?? [] } catch { slugs = [] }
    if (!slugs.length) {
      try { slugs = chatSlugsFor(d.bot) } catch { slugs = [] }
    }
    own = slugs.some(s => ownerHasSlug(owner, s))
  }
  if (own) return null
  const workspace = card.workspace ?? null
  try {
    writeDelegationAudit(db, {
      event: 'approval_denied', grant_id: d.grantId, objective_id: card.id, workspace, bot_name: d.bot, action: 'merge',
      actor, agent_key_id: key.id, agent_key_label: key.label, reason: 'grant_merge:not_owned', message,
    })
  } catch (err) {
    console.warn('[grant-merge] audit write failed:', (err as Error).message)
  }
  return {
    status: 403,
    body: { error: `card #${card.id} is not one of ${d.bot}'s own cards, so ${d.bot}'s merge grant does not cover it.`, code: 'not_owned', merged: false },
  }
}

/**
 * Which door the approval came through, for the audit row and the card line.
 * The card-message path omits it (the request's agent key is used); a chat
 * turn (obj 901347, services/agent-chat/grant-merge-tool.ts) has no agent key
 * and passes `{ id: null, label: 'chat:<slug>' }`.
 */
export interface GrantMergeVia {
  id: number | null
  label: string
  /** The chat bot's slug, for the person's GitHub "Who can use it" rule (obj 901372). */
  agent?: string
}

export async function runGrantApprovedMerge(
  req: AuthRequest,
  card: Objective,
  d: Allowed,
  message: string,
  via?: GrantMergeVia,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const db = getDb()
  const key: GrantMergeVia = via ?? { id: req.agentKey!.id, label: req.agentKey!.label }
  const actor = req.user?.username ?? 'unknown'
  const base = {
    objective_id: card.id,
    workspace: card.workspace ?? null,
    bot_name: d.bot,
    action: 'merge',
    actor,
    agent_key_id: key.id,
    agent_key_label: key.label,
    message,
  }

  // The grantor is the person this request acts for (grantDecision keys the grant
  // on req.user), so theirs is the GitHub connection a merge may fall back to.
  const merged = await mergeUnderGrant(card, {
    grantId: d.grantId,
    auth: { grantorUserId: req.user?.id ?? null, agent: via?.agent ?? null },
  })
  if (!merged.ok) {
    try {
      writeDelegationAudit(db, { ...base, event: merged.code === 'branch_updated_ci_pending' ? 'approval_used' : 'approval_denied', grant_id: d.grantId, reason: `grant_merge:${merged.code}` })
    } catch (err) {
      console.warn('[grant-merge] audit write failed:', (err as Error).message)
    }
    console.warn(`[grant-merge] card #${card.id} refused (${merged.code}): ${merged.error}`)
    return { status: merged.status, body: { error: merged.error, code: merged.code, merged: false } }
  }

  const mergeLine = merged.alreadyMerged
    ? `PR #${merged.prNumber} (${merged.repo}) was already merged on GitHub — card closed on the approval of ${d.bot} on behalf of ${d.onBehalfOf} under grant #${d.grantId} (merge)`
    : `Squash-merged PR #${merged.prNumber} (${merged.repo}) — approved by ${d.bot} on behalf of ${d.onBehalfOf} under grant #${d.grantId} (merge). ` +
      notLiveSentence(merged.migrationPaths)
  try {
    writeDelegationAudit(db, {
      ...base,
      event: 'approval_used',
      grant_id: d.grantId,
      reason: merged.alreadyMerged
        ? `grant_merge:already_merged ${merged.repo}#${merged.prNumber}; card closed`
        : `grant_merge:squash-merged ${merged.repo}#${merged.prNumber} at ${merged.headSha || 'unknown sha'}; ${merged.ci}`,
    })
    logActivity({
      project: card.project || 'operationkit',
      workspace: card.workspace ?? undefined,
      objective_id: card.id,
      event_type: 'decision',
      title: mergeLine,
      detail: `> ${message.trim().slice(0, 500)}`,
      metadata: {
        kind: 'grant_merge',
        grant_id: d.grantId,
        bot: d.bot,
        on_behalf_of: d.onBehalfOf,
        repo: merged.repo,
        pr_number: merged.prNumber,
        head_sha: merged.headSha,
        live: false,
        migration_paths: merged.migrationPaths,
        agent_key_id: key.id,
        agent_key_label: key.label,
        already_merged: merged.alreadyMerged === true,
      },
    })
  } catch (err) {
    console.warn('[grant-merge] audit/card line failed:', (err as Error).message)
  }

  // Only now, with the PR merged, close the card.
  const done = await runStatusChange(req, card.id, 'done', {
    actor: via ? `bot:${d.bot} (${key.label})` : `bot:${d.bot} (key ${key.label})`,
    pathway: `grant-merge:#${d.grantId}`,
    humanTerminal: false,
  })
  // A merged-PR webhook (services/merged-pr-close.ts) can close the card between
  // the merge and this move; the card being done is the outcome we wanted.
  const nowDone = done.code !== 200 && (db.prepare('SELECT status FROM objectives WHERE id = ?').get(card.id) as { status?: string } | undefined)?.status === 'done'
  if (done.code !== 200 && !nowDone) {
    console.warn(`[grant-merge] card #${card.id}: PR #${merged.prNumber} merged but the done move was refused (${done.code})`)
    return {
      status: done.code,
      body: {
        ...(done.body as object),
        merged: true,
        pr_url: merged.prUrl,
        error: `PR #${merged.prNumber} was squash-merged, but the card could not be marked done: ${(done.body as { error?: string } | undefined)?.error ?? `status ${done.code}`}`,
        code: 'merged_not_done',
      },
    }
  }
  return {
    status: 200,
    body: { ...(nowDone ? {} : (done.body as object)), merged: true, already_merged: merged.alreadyMerged === true, pr_url: merged.prUrl, merge_line: mergeLine },
  }
}
