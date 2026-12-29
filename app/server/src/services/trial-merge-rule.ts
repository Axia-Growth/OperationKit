/**
 * Trial merge rule (obj 905106, owner decision #2230, repo scope decision #2233).
 *
 * A bot may merge the pull request of a card IT OWNS without raising a merge
 * decision and without "merge" typed in chat, when a per-workspace switch is on.
 * The switch is OFF by default (no settings row = off), only an admin signed in
 * in the browser can switch it on (routes/admin-trial-merge-rule.ts), it exists
 * only for the workspaces in `TRIAL_RULE_WORKSPACES`, and it is a TRIAL: each
 * switch-on carries who, why and an end date 14 days later, after which the rule
 * stops applying until an admin renews it.
 *
 * This is not a second merge policy. The merge itself is `mergeUnderGrant`
 * (services/grant-merge.ts) unchanged, so the reserved list (PR 645 …), the
 * production-issue / money-path / Strategy / project walls, verdict `pass`, the
 * pass-is-for-this-head check, the hold label, strict live CI (zero / pending /
 * unreadable = not green), CLEAN only and `--match-head-commit` are the same
 * code every bot merge already runs. On top of that this file checks, at merge
 * time:
 *   - the workspace switch is on and inside its 14 days;
 *   - the card is owned by the bot asking (`cardOwnerBot`, approval rule);
 *   - the card carries no merge hold (`objectives.merge_hold`);
 *   - the AI review recorded the commit it passed;
 *   - the repo is one where a merge does not deploy production: this install's
 *     own code repo (its deploy is the server's own, and is held for these
 *     merges through `isQuietPolicyMerge`), or a repo on the admin-kept list
 *     `trial_merge_rule_repos:<workspace>` (empty at first). Every other repo
 *     is left out: the server has no data saying its merges do not deploy;
 *   - the PR changes no migration / schema file, nothing under `.github/`, and
 *     no protected file (`protectedPaths`).
 *
 * Never read or written here: `auto_merge_enabled`, any approval grant, any
 * deploy switch. A merge under the rule never starts a deploy.
 *
 * Every attempt writes one `decision_policy_audit` row (action
 * `trial_merge_rule`); a merge also posts one card line with the PR, the commit
 * and the time of the CI read. A refusal names the condition and merges nothing.
 */
import type Database from 'better-sqlite3'
import { readSetting } from '../lib/settings.js'
import { recordSettingChange } from '../lib/setting-changes.js'
import { cardOwnerBot, ownerHasSlug } from './bots/card-owner.js'
import { registryKey } from './bots/bot-registry.js'
import { loadReservedPrs, mergeUnderGrant, precheckGrantMerge, type GrantMergeCard, type GrantMergeDeps, type ReservedPr } from './grant-merge.js'
import { resolveMergeGithubAuth } from './grant-merge-github-auth.js'
import { repoFromPrUrl } from './ci-green-gate-run.js'
import { isSha } from './review-head.js'
import { riskyPaths } from './decision-quiet-merge.js'
import { setPolicyAuditOutcome, writePolicyAudit } from './decision-policy-audit.js'
import { selfRepo } from './auto-deploy.js'
import type { ExecFn } from './ci-green-gate-decide.js'

/** The only workspaces the rule exists for (decision #2230: "Yes, both workspaces"). */
export const TRIAL_RULE_WORKSPACES: readonly string[] = ['operationkit', 'your-org']
export const TRIAL_RULE_DAYS = 14
export const TRIAL_RULE_WHY = 'Owner decision #2230: bots merge their own green, reviewed pull requests without asking (2-week trial).'
export const TRIAL_RULE_LABEL = 'merged under the trial rule'
const DAY_MS = 24 * 60 * 60 * 1000

export const trialRuleKey = (workspace: string): string => `trial_merge_rule:${workspace}`
export const trialRuleReposKey = (workspace: string): string => `trial_merge_rule_repos:${workspace}`

const lower = (v: unknown): string => String(v ?? '').trim().toLowerCase()

export function isTrialRuleWorkspace(workspace: string | null | undefined): boolean {
  return TRIAL_RULE_WORKSPACES.includes(String(workspace ?? '').trim())
}

interface StoredRule {
  on: boolean
  by: string
  by_user_id: number | null
  why: string
  switched_on_at: string
  ends_at: string
}

export interface TrialRuleState {
  workspace: string
  /** The rule exists for this workspace at all. */
  eligible: boolean
  /** The admin's switch. */
  on: boolean
  /** On AND inside its trial window: the only state in which anything merges. */
  active: boolean
  /** On, but past its end date: nothing merges until an admin renews it. */
  expired: boolean
  by: string | null
  by_user_id: number | null
  why: string | null
  switched_on_at: string | null
  ends_at: string | null
  /** The admin-kept list of repos (`owner/name`, lower case) whose merges do not deploy. */
  repos: string[]
}

function parseStored(raw: string | null): StoredRule | null {
  if (!raw) return null
  try {
    const j = JSON.parse(raw) as Partial<StoredRule>
    if (!j || typeof j !== 'object' || j.on !== true) return null
    const ends = Date.parse(String(j.ends_at ?? ''))
    const start = Date.parse(String(j.switched_on_at ?? ''))
    // No readable dates = not a valid trial = off (fail closed).
    if (!Number.isFinite(ends) || !Number.isFinite(start)) return null
    return {
      on: true,
      by: String(j.by ?? '').slice(0, 120),
      by_user_id: Number.isInteger(j.by_user_id) ? Number(j.by_user_id) : null,
      why: String(j.why ?? '').slice(0, 500),
      switched_on_at: new Date(start).toISOString(),
      ends_at: new Date(ends).toISOString(),
    }
  } catch {
    return null
  }
}

/** Drop every trailing character that is in `chars`. A plain loop: linear on any input. */
function dropTrailing(s: string, chars: string): string {
  let end = s.length
  while (end > 0 && chars.includes(s[end - 1])) end--
  return end === s.length ? s : s.slice(0, end)
}

const REPO_RE = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/

/** Parse the admin list: `owner/name`, one per line or comma separated. Bad entries are dropped. */
export function parseTrialRepos(raw: string | null | undefined): string[] {
  const out = new Set<string>()
  for (const tok of String(raw ?? '').split(/[\s,;]+/)) {
    const t = dropTrailing(lower(tok).replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, ''), '/')
    if (REPO_RE.test(t)) out.add(t)
  }
  return [...out]
}

/** The rule's state for a workspace. Any read error = off. Never throws. */
export function readTrialRule(db: Database.Database, workspace: string | null | undefined, now: Date = new Date()): TrialRuleState {
  const ws = String(workspace ?? '').trim()
  const off: TrialRuleState = { workspace: ws, eligible: isTrialRuleWorkspace(ws), on: false, active: false, expired: false, by: null, by_user_id: null, why: null, switched_on_at: null, ends_at: null, repos: [] }
  if (!off.eligible) return off
  let stored: StoredRule | null = null
  let repos: string[] = []
  try {
    stored = parseStored(readSetting(db, trialRuleKey(ws)))
    repos = parseTrialRepos(readSetting(db, trialRuleReposKey(ws)))
  } catch {
    return off
  }
  if (!stored) return { ...off, repos }
  const expired = now.getTime() >= Date.parse(stored.ends_at)
  return { ...off, on: true, active: !expired, expired, by: stored.by, by_user_id: stored.by_user_id, why: stored.why, switched_on_at: stored.switched_on_at, ends_at: stored.ends_at, repos }
}

export interface TrialRuleActor {
  userId: number
  username: string
}

function writeSetting(db: Database.Database, key: string, value: string, workspace: string, actor: TrialRuleActor, reason: string): void {
  const old = readSetting(db, key)
  db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value)
  recordSettingChange(db, { key, oldValue: old, newValue: value, workspace, actor: actor.username, actorUserId: actor.userId, via: 'admin-trial-merge-rule', reason })
}

/**
 * Switch the rule on or off for one workspace. On = a NEW 14-day trial from now
 * (switching on again while it is on, or after it ended, is the renewal). The
 * caller is responsible for who may call this (browser admin, at the route).
 */
export function setTrialRule(db: Database.Database, workspace: string, enabled: boolean, actor: TrialRuleActor, now: Date = new Date()): TrialRuleState {
  if (!isTrialRuleWorkspace(workspace)) throw new Error(`The trial merge rule does not exist for workspace "${workspace}".`)
  const value: StoredRule | { on: false; by: string; by_user_id: number; switched_off_at: string } = enabled
    ? { on: true, by: actor.username, by_user_id: actor.userId, why: TRIAL_RULE_WHY, switched_on_at: now.toISOString(), ends_at: new Date(now.getTime() + TRIAL_RULE_DAYS * DAY_MS).toISOString() }
    : { on: false, by: actor.username, by_user_id: actor.userId, switched_off_at: now.toISOString() }
  writeSetting(db, trialRuleKey(workspace), JSON.stringify(value), workspace, actor, enabled ? `Trial merge rule switched on for ${TRIAL_RULE_DAYS} days. ${TRIAL_RULE_WHY}` : 'Trial merge rule switched off.')
  return readTrialRule(db, workspace, now)
}

/** Save the admin-kept repo list for one workspace. Returns the entries that were not valid `owner/name`. */
export function setTrialRuleRepos(db: Database.Database, workspace: string, raw: string | string[], actor: TrialRuleActor): { repos: string[]; rejected: string[] } {
  if (!isTrialRuleWorkspace(workspace)) throw new Error(`The trial merge rule does not exist for workspace "${workspace}".`)
  const text = Array.isArray(raw) ? raw.join('\n') : String(raw ?? '')
  const repos = parseTrialRepos(text).slice(0, 50)
  const tokens = text.split(/[\s,;]+/).map(t => t.trim()).filter(Boolean)
  const rejected = tokens.filter(t => parseTrialRepos(t).length === 0)
  writeSetting(db, trialRuleReposKey(workspace), repos.join('\n'), workspace, actor, 'Trial merge rule: repos whose merges do not deploy.')
  return { repos, rejected }
}

/** Why a repo is covered, or null when a merge there may deploy / is unknown. */
export function trialRepoCover(state: Pick<TrialRuleState, 'repos'>, repo: string, self: string = selfRepo()): 'own_code_repo' | 'admin_list' | null {
  const r = lower(repo)
  if (!r) return null
  if (self && lower(self) === r) return 'own_code_repo'
  return state.repos.includes(r) ? 'admin_list' : null
}

/**
 * Files that keep a PR out of the rule: a database migration or schema change,
 * anything under `.github/` (workflows, CodeQL, rulesets), a rebuild / install
 * / dependency-manifest file, CODEOWNERS (all `riskyPaths`), branch-protection
 * or CodeQL config wherever it sits, and `mobile/` in the install's own repo
 * (a push to main there publishes a TestFlight build by itself).
 */
export function protectedPaths(files: readonly string[]): string[] {
  const out = new Set<string>(riskyPaths(files))
  for (const f of files) {
    const p = String(f || '').replace(/^\.?\//, '')
    const base = p.split('/').pop() || ''
    if (/^mobile\//.test(p)) out.add(p)
    else if (/^(branch[-_]?protection|rulesets?)([-_.][^/]*)?$/i.test(base) || /^codeql[-_]config/i.test(base) || /^(qlpack|codeql-pack)(\.lock)?\.ya?ml$/i.test(base)) out.add(p)
    else if (/(^|\/)(vercel|netlify|fly|render|wrangler|app)\.(json|toml|ya?ml)$/i.test(p) || /(^|\/)Procfile$/.test(p)) out.add(p)
  }
  return [...out]
}

export type TrialRefusalCode =
  | 'not_a_trial_workspace'
  | 'switch_off'
  | 'trial_ended'
  | 'not_owned'
  | 'merge_hold'
  | 'review_commit_unknown'
  | 'deploys_on_merge'
  | 'files_unreadable'
  | 'protected_change'
  | 'check_failed'
  | string // a `mergeUnderGrant` / `precheckGrantMerge` refusal code, unchanged

type CardRow = GrantMergeCard & { owner_bot: string | null; agent_context: string | null; merge_hold: number | null; deleted_at: string | null }

export type TrialCandidate =
  | { ok: true; card: GrantMergeCard; repo: string; prNumber: number; botSlug: string; state: TrialRuleState; cover: 'own_code_repo' | 'admin_list' }
  | { ok: false; code: TrialRefusalCode; reason: string; /** The switch is on (active or ended) for the card's workspace. */ ruleOn: boolean }

function askingBotOwns(db: Database.Database, card: CardRow, botSlug: string | null): boolean {
  const slug = lower(botSlug)
  if (!slug) return false
  const owner = cardOwnerBot({ id: card.id, owner_bot: card.owner_bot, agent_context: card.agent_context }, db)
  if (!owner) return false
  if (ownerHasSlug(owner, slug, { approval: true })) return true
  // The asker named itself by its registry id / display name (what `owner_bot` holds).
  const key = registryKey(slug)
  return (!!owner.botId && registryKey(owner.botId) === key) || registryKey(owner.name) === key
}

/**
 * The checks that need no GitHub call. Reads only. With the switch off (or a
 * workspace the rule does not exist for) it returns before reading anything
 * else, so an install with the switch off behaves exactly as before.
 */
export function trialMergeCandidate(
  db: Database.Database,
  input: { objectiveId: number | null; botSlug: string | null },
  opts: { now?: Date; reserved?: readonly ReservedPr[]; selfRepo?: string } = {},
): TrialCandidate {
  const no = (code: TrialRefusalCode, reason: string, ruleOn: boolean): TrialCandidate => ({ ok: false, code, reason, ruleOn })
  if (input.objectiveId == null) return no('check_failed', 'not about a card', false)
  let card: CardRow | undefined
  try {
    card = db.prepare(
      `SELECT id, title, description, status, type, workspace, project, pr_url, pr_number, is_strategy, ai_review_verdict, ai_review_head_sha, origin,
              owner_bot, agent_context, merge_hold, deleted_at
         FROM objectives WHERE id = ?`,
    ).get(input.objectiveId) as CardRow | undefined
  } catch {
    return no('check_failed', 'the card could not be read', false)
  }
  if (!card || card.deleted_at) return no('check_failed', 'card not found', false)
  const ws = String(card.workspace ?? '').trim()
  if (!isTrialRuleWorkspace(ws)) return no('not_a_trial_workspace', `the trial merge rule does not exist for workspace "${ws || 'none'}"`, false)
  const state = readTrialRule(db, ws, opts.now ?? new Date())
  if (!state.on) return no('switch_off', `the trial merge rule is switched off for ${ws}`, false)
  if (!state.active) return no('trial_ended', `the trial merge rule for ${ws} ended on ${state.ends_at?.slice(0, 10)} and has not been renewed`, true)
  if (!askingBotOwns(db, card, input.botSlug)) return no('not_owned', `card #${card.id} is not owned by ${input.botSlug || 'the bot asking'}; the rule covers only a bot's own cards`, true)
  if (card.merge_hold) return no('merge_hold', `card #${card.id} carries a merge hold (PR only) that only the owner lifts`, true)
  const pre = precheckGrantMerge(card, opts.reserved ?? loadReservedPrs())
  if (pre) return no(pre.code, pre.error.replace(/\s*Nothing was merged.*$/i, ''), true)
  if (!isSha(card.ai_review_head_sha ?? '')) return no('review_commit_unknown', 'the AI review did not record which commit it passed, so the pass cannot be tied to the PR head', true)
  const repo = repoFromPrUrl(card.pr_url)
  if (!repo) return no('pr_state_unreadable', 'the card has no GitHub PR link', true)
  const cover = trialRepoCover(state, repo, opts.selfRepo ?? selfRepo())
  if (!cover) {
    return no('deploys_on_merge', `${repo} is not a repo the rule covers: a merge there may deploy production by itself, so it stays with the owner (the rule covers this install's own code repo and the admin's list for ${ws})`, true)
  }
  return { ok: true, card, repo, prNumber: Number(card.pr_number), botSlug: lower(input.botSlug), state, cover }
}

export type TrialMergeOutcome =
  | { outcome: 'merged'; text: string; repo: string; prNumber: number; headSha: string; ciReadAt: string; auditId: number | null }
  | { outcome: 'refused'; code: TrialRefusalCode; reason: string; text: string; /** CI still running / branch just updated: ask again later. */ waiting: boolean; auditId: number | null }

export interface TrialMergeDeps {
  exec?: ExecFn
  merge?: (card: GrantMergeCard, deps: GrantMergeDeps) => ReturnType<typeof mergeUnderGrant>
  /** Close the card after the merge (default: the merged-PR close path). */
  closeCard?: (repo: string, prNumber: number) => void
  now?: () => Date
  reserved?: readonly ReservedPr[]
  selfRepo?: string
}

function cardLine(db: Database.Database, card: GrantMergeCard, title: string, detail: string, meta: Record<string, unknown>): void {
  try {
    db.prepare(`INSERT INTO activity_log (project, workspace, objective_id, event_type, title, detail, metadata) VALUES (?, ?, ?, 'decision', ?, ?, ?)`)
      .run(card.project || 'operationkit', card.workspace || null, card.id, title.slice(0, 300), detail.slice(0, 1000), JSON.stringify({ kind: 'trial_merge_rule', ...meta }))
  } catch (err) {
    console.warn('[trial-merge-rule] could not write the card line:', err instanceof Error ? err.message : String(err))
  }
}

function defaultCloseCard(repo: string, prNumber: number): void {
  void import('./merged-pr-close.js')
    .then(m => m.closeCardsForMergedPr({ repo, prNumber }))
    .catch(err => console.warn(`[trial-merge-rule] could not close the card for merged PR #${prNumber}:`, err instanceof Error ? err.message : String(err)))
}

/**
 * Check everything again and merge, or refuse with the condition that failed.
 * Never throws. `via` says which door asked (a raised merge ask, or the chat tool).
 */
export async function runTrialMerge(
  db: Database.Database,
  p: { objectiveId: number; botSlug: string | null; via: string; decisionId?: number | null; question?: string | null },
  deps: TrialMergeDeps = {},
): Promise<TrialMergeOutcome> {
  const now = deps.now ?? (() => new Date())
  // The switch, the trial window, ownership, the hold and the repo are re-read here: merge time.
  const c = trialMergeCandidate(db, { objectiveId: p.objectiveId, botSlug: p.botSlug }, { now: now(), reserved: deps.reserved, selfRepo: deps.selfRepo })
  if (!c.ok) {
    return { outcome: 'refused', code: c.code, reason: c.reason, text: `Not merged under the trial rule: ${c.reason}. Nothing was merged.`, waiting: false, auditId: null }
  }
  const { card, repo, prNumber } = c
  // Written BEFORE the merge with outcome `merging`: the merged-PR webhook reads
  // it (`isQuietPolicyMerge`) and never auto-deploys a merge made under the rule.
  const auditId = writePolicyAudit(db, {
    workspace: card.workspace ?? '', decisionId: p.decisionId ?? null, objectiveId: card.id, loopId: null, agentSlug: c.botSlug,
    action: 'trial_merge_rule', mode: 'live', kind: null, category: 'merge_pr', ownerUserId: c.state.by_user_id,
    question: p.question || `Merge PR #${prNumber} (${repo})? (${p.via})`,
    text: `Checking PR #${prNumber} (${repo}) under the trial merge rule.`, outcome: 'merging', repo, prNumber,
  })
  const refuse = (code: TrialRefusalCode, reason: string, waiting = false): TrialMergeOutcome => {
    const text = waiting
      ? `Not merged yet under the trial rule: ${reason}. Nothing was merged. Ask again once the checks are green.`
      : `Not merged under the trial rule (${code}): ${reason}. Nothing was merged.`
    if (auditId != null) setPolicyAuditOutcome(db, auditId, waiting ? 'waiting' : 'refused', text)
    cardLine(db, card, text.length > 300 ? `Not merged under the trial rule (${code}). Nothing was merged.` : text, `PR #${prNumber} (${repo}). ${reason}.`, { outcome: waiting ? 'waiting' : 'refused', code, repo, pr_number: prNumber, bot: c.botSlug, audit_id: auditId, via: p.via })
    return { outcome: 'refused', code, reason, text, waiting, auditId }
  }
  try {
    let exec = deps.exec
    if (!exec) {
      const auth = resolveMergeGithubAuth({ workspace: card.workspace, grantorUserId: c.state.by_user_id, agent: c.botSlug })
      if (!auth) return refuse('github_credential_missing', 'the server has no GitHub credential for merges')
      exec = auth.exec
    }
    let files: string[]
    try {
      const raw = await exec('gh', ['pr', 'view', String(prNumber), '--repo', repo, '--json', 'files'])
      const j = JSON.parse(raw) as { files?: Array<{ path?: string }> }
      if (!Array.isArray(j.files)) return refuse('files_unreadable', "the PR's file list could not be read")
      files = j.files.map(f => String(f?.path ?? '')).filter(Boolean)
    } catch (err) {
      return refuse('files_unreadable', `the PR's file list could not be read (${err instanceof Error ? err.message : String(err)})`)
    }
    const hit = protectedPaths(files)
    if (hit.length) {
      return refuse('protected_change', `the PR changes ${hit.slice(0, 3).join(', ')}${hit.length > 3 ? ` and ${hit.length - 3} more` : ''} (a database, workflow or protected file)`)
    }
    // The time of the CI read `mergeUnderGrant` takes just before it merges.
    let ciReadAt = ''
    const inner = exec
    const timed: ExecFn = async (file, args) => {
      const out = await inner(file, args)
      if (args.some(a => String(a).includes('statusCheckRollup'))) ciReadAt = now().toISOString()
      return out
    }
    const result = await (deps.merge ?? mergeUnderGrant)(card, { exec: timed, reserved: deps.reserved })
    if (!result.ok) {
      const waiting = result.pending === true || result.code === 'branch_updated_ci_pending'
      return refuse(result.code, result.error.replace(/\s*Nothing was merged.*$/i, '').replace(/\s*The card was not closed\.?$/i, '').replace(/\.$/, ''), waiting)
    }
    if (!ciReadAt) ciReadAt = now().toISOString()
    const text = result.alreadyMerged
      ? `PR #${prNumber} (${repo}) was already merged on GitHub; nothing was merged under the trial rule. The card closes through the merged-PR flow.`
      : `PR #${prNumber} (${repo}) ${TRIAL_RULE_LABEL}: squash-merged at ${result.headSha.slice(0, 12)}; CI read ${ciReadAt} (${result.ci}). Merged, not deployed: the owner deploys.`
    if (auditId != null) setPolicyAuditOutcome(db, auditId, 'merged', text)
    cardLine(db, card, text, `Asked by ${c.botSlug} (${p.via}). Rule switched on by ${c.state.by || 'an admin'}, ends ${c.state.ends_at?.slice(0, 10)}. ${TRIAL_RULE_WHY}`, {
      outcome: 'merged', repo, pr_number: prNumber, head_sha: result.headSha, ci_read_at: ciReadAt, ci: result.ci, bot: c.botSlug,
      audit_id: auditId, via: p.via, live: false, cover: c.cover, already_merged: result.alreadyMerged === true,
    })
    try {
      ;(deps.closeCard ?? defaultCloseCard)(repo, prNumber)
    } catch (err) {
      console.warn(`[trial-merge-rule] card #${card.id}: close after merge failed:`, err instanceof Error ? err.message : String(err))
    }
    return { outcome: 'merged', text, repo, prNumber, headSha: result.headSha, ciReadAt, auditId }
  } catch (err) {
    return refuse('check_failed', `the merge check failed (${err instanceof Error ? err.message : String(err)})`)
  }
}

/**
 * The lines a bot's instructions carry while the rule is active in a workspace.
 * Off, ended or another workspace = [] (the prompt is unchanged).
 */
export function trialMergeRulePromptLines(db: Database.Database, workspace: string | null | undefined, now: Date = new Date()): string[] {
  let s: TrialRuleState
  try {
    s = readTrialRule(db, workspace, now)
  } catch {
    return []
  }
  if (!s.active) return []
  return [
    `Trial merge rule (on in ${s.workspace} until ${s.ends_at?.slice(0, 10)}, switched on by ${s.by || 'an admin'}; ${TRIAL_RULE_WHY}): for the pull request of a card YOU own, do not ask a person to merge and do not wait for "merge" typed in chat. Ask the server to merge it (merge_approved_pr in chat, or raise the merge as a decision on the card: the server merges instead of asking). The server merges only when ALL hold at that moment: the AI review passed the PR's current commit; every check is green on a fresh read; the PR is open, clean and not labelled hold; the card has no merge hold; the PR is not reserved (645) or a production-issue fix; it changes no database, workflow or protected file; and a merge to that repo does not deploy production (this install's own code repo and the admin's listed repos only).`,
    'If the server refuses, it names the condition that failed and merges nothing. Fix what you can (update the branch, wait for checks, ask for a fresh AI review). A PR the rule does not cover is asked exactly as before: raise the merge decision for the person.',
    'Merged is not deployed. The rule never deploys. Deploys, spending, sending messages to people, secrets and keys, legal and direction calls, and any merge that deploys production stay with the owner.',
  ]
}
