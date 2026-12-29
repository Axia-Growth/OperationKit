/**
 * The gate on raising a decision (obj 902656). Every raise with a full briefing
 * goes through `planRaise` (called by `raiseDecision`), so the rule holds for
 * workers (POST /api/decisions), job dispositions, chat bots (`raise_decision`)
 * and any later door, not only in prompt words.
 *
 * Order (the rules themselves are in shared/decision-rules.ts):
 *   merged → remembered → covered_by_context → answered_before →
 *   auto_merge_safe_pr → trust_gate → not_a_person_call → over_cap → raise
 * (`trust_gate` is obj 904839, behind `decision_trust_gates_enabled`, default OFF.)
 * (`covered_by_context` and `auto_merge_safe_pr` are obj 904838, each behind its
 * own switch, default OFF; in shadow mode they only report through `onShadow`.)
 *
 * A raise that is not asked is STORED, withdrawn, with the reason and the
 * default the worker takes ("I went with B because …"), plus one card line in
 * activity_log, so nothing disappears. It is never recorded as `decided`: the
 * person did not answer it.
 *
 * Switch: on by default. `settings.decision_rules_enabled='0'` turns it off;
 * env `CC_DECISION_RULES_ENABLED` (0|1) wins.
 */
import type Database from 'better-sqlite3'
import {
  ANSWERED_RECENTLY_DAYS,
  DECISION_CAP_PER_BOT,
  DECISION_RULE_LIMITS,
  DENY_CHOICE,
  RAISE_POLICY_TEXT,
  askableKind,
  blockerKey,
  type BlockerKey,
  isCloseCardAsk,
  isMergeWithoutReviewAsk,
  isReviewExhaustedAsk,
  rememberByDefault,
  sameBlocker,
  chosenLabel,
  decisionRuleLine,
  isSameQuestion,
  questionSimilarity,
  type DecisionBriefing,
  type DecisionRuleView,
  type DecisionView,
  type RaisePolicyAction,
  type RealDecisionKind,
} from '@operationkit/shared'
import { readSetting } from '../lib/settings.js'
import { initDecisionRulesSchema } from '../db/schema/decision-rules.js'
import { isDiskSpaceAsk, openHostDiskDecisionIn } from '../lib/disk-space-ask.js'
import { cardOwnerBot, type CardOwnerOptions } from './bots/card-owner.js'
import { resolveCardWakeRoute } from './agent-chat/card-wake-routing.js'
import { REVIEW_HANDBACK_NEED } from './review-handback.js'
import { briefingText, checkContext, contextFilterMode, isDirectionCall } from './decision-context-filter.js'
import { autoMergeSafeMode, isMergeAsk, quietMergeCandidate, type QuietMergeCandidate } from './decision-quiet-merge.js'
import { isTrialRuleWorkspace, trialMergeCandidate, type TrialCandidate } from './trial-merge-rule.js'
import { openGateForRaise } from './decision-trust-gates.js'

/** Kinds where an earlier answer is never reused without a saved rule (a new spend is a new ask). */
const NO_IMPLICIT_REUSE: readonly RealDecisionKind[] = ['money', 'legal', 'destructive', 'deploy']

/** obj 902837: the owner bot raising a review-rounds ask reaches a person only for these. */
const REVIEW_PERSON_KINDS: readonly RealDecisionKind[] = ['money', 'legal', 'direction']

/** Same card / loop: a looser match still counts as the same ask. */
const SAME_TARGET_THRESHOLD = 0.5

export function decisionRulesEnabled(db: Database.Database): boolean {
  const env = process.env.CC_DECISION_RULES_ENABLED
  if (env === '0') return false
  if (env === '1') return true
  try {
    return readSetting(db, 'decision_rules_enabled') !== '0'
  } catch {
    return true
  }
}

export interface RaisePlanInput {
  objectiveId: number | null
  loopId: number | null
  workspace: string
  agentSlug: string | null
  briefing: DecisionBriefing
  /** The raise carries an inline secret form (obj 902688): always a sign-in call. */
  secretRequest?: boolean
}

export type RaisePlan =
  | { action: 'raise'; kind: RealDecisionKind }
  | { action: 'merged'; existingId: number; kind: RealDecisionKind | null; text: string }
  | {
      action: Exclude<RaisePolicyAction, 'merged'>
      kind: RealDecisionKind | null
      /** The option key the worker goes with, when there is one. */
      chosen: string | null
      /** One line for the card and the worker: what was done instead of asking. */
      text: string
      ruleId?: number
      previousId?: number
      /** `closed_merged`: the merged pull request the card is closed for. */
      pr?: { repo: string; number: number }
      /** `to_owner_bot`: the card's owner bot (display name). */
      ownerBot?: string
      /** `covered_by_context`: the passage that answers it. */
      citation?: string
      /** `auto_merge_safe_pr` (and a `trust_gate` on a merge ask): the card and PR the server merges quietly. */
      quietMerge?: Extract<QuietMergeCandidate, { ok: true }>
      /** `trust_gate` (obj 904839): the open gate that settled it. */
      trustGate?: { id: number; category: string; ownerUserId: number }
      /** `trial_merge_rule` (obj 905106): the card and PR the server merges under the trial rule. */
      trialMerge?: Extract<TrialCandidate, { ok: true }>
    }

/** obj 904838: what a Phase 2 step WOULD have done while its switch is in shadow mode. */
export interface RaiseShadow {
  action: 'covered_by_context' | 'auto_merge_safe_pr'
  kind: RealDecisionKind | null
  chosen: string | null
  text: string
  citation?: string
  quietMerge?: Extract<QuietMergeCandidate, { ok: true }>
}

interface OpenRow {
  id: number
  objective_id: number | null
  loop_id: number | null
  question: string
  context: string
  options: string
  recommended_why: string | null
}

/** The card's merged pull request, when it has one (objective_prs, else the card's own PR fields). */
function mergedPrOf(db: Database.Database, objectiveId: number): { repo: string; number: number } | null {
  try {
    const r = db
      .prepare("SELECT repo, pr_number, pr_url FROM objective_prs WHERE objective_id = ? AND state = 'merged' ORDER BY id DESC LIMIT 1")
      .get(objectiveId) as { repo: string | null; pr_number: number; pr_url: string | null } | undefined
    if (!r) return null
    const repo = r.repo || /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(r.pr_url ?? '')?.[1] || ''
    return repo ? { repo, number: Number(r.pr_number) } : null
  } catch {
    return null
  }
}

/**
 * obj 902837 review: may the blocker-key path (same blocker, other words) join
 * two asks? Never for money, legal, destructive or deploy asks, and never for a
 * secret or sign-in the person must enter themselves: on BOTH sides. Those only
 * ever match on the strict same-words path, as before this card.
 */
const PERSON_ENTRY = /\b(?:password|passcode|2fa|two[- ]factor|one[- ]time (?:code|password)|otp|verification code|paste (?:the |your )?(?:key|token|secret)|enter (?:the |your )?(?:key|token|secret|password)|your (?:own )?(?:login|sign[- ]?in|account|password))\b/i

function isProtectedKind(kind: RealDecisionKind | null): boolean {
  return !!kind && NO_IMPLICIT_REUSE.includes(kind)
}

function blockerPathAllowed(a: { question?: string | null; context?: string | null; options?: unknown; recommended_why?: string | null }, extra: { secretRequest?: boolean; kind?: RealDecisionKind | null } = {}): boolean {
  if (extra.secretRequest) return false
  const kind = extra.kind !== undefined ? extra.kind : askableKind(a)
  if (isProtectedKind(kind)) return false
  if (PERSON_ENTRY.test(`${a.question ?? ''}\n${a.context ?? ''}`)) return false
  return true
}

/**
 * obj 904834 (decision #2164): does the grant a card says it is missing already
 * exist? The checker is registered by card-access-preflight.ts (it owns the
 * spawn / broker checks; importing it here would be a cycle). It returns one
 * plain sentence naming what was found, or null when the grant is missing or
 * cannot be told. Read-only: it never changes a grant, a rule or a secret.
 */
export type ExistingGrantChecker = (db: Database.Database, objectiveId: number, key: BlockerKey) => string | null
let existingGrantChecker: ExistingGrantChecker | null = null
export function registerExistingGrantChecker(fn: ExistingGrantChecker | null): void {
  existingGrantChecker = fn
}

/**
 * An ask that says the grant is there but BROKEN or too narrow (expired,
 * revoked, refused, wrong scope) is not "it already exists": the person may
 * have to sign in again or widen it, so it is never settled by the check below.
 */
const GRANT_BROKEN = /\b(?:expired?|expir(?:es|ing)|revoked?|invalid|rejected|refused|denied|401|403|bad credentials|re-?connect|re-?authori[sz]e|scopes?|wrong (?:key|token|account))\b/i

function existingGrantFound(db: Database.Database, input: RaisePlanInput, kind: RealDecisionKind | null, checker: ExistingGrantChecker | null): string | null {
  if (input.objectiveId == null || !checker) return null
  const b = input.briefing
  if (!blockerPathAllowed(b, { secretRequest: input.secretRequest, kind })) return null
  const key = blockerKey(b)
  if (!key || (key.type !== 'secret' && key.type !== 'github_access')) return null
  if (GRANT_BROKEN.test(`${b.question}\n${b.context}`)) return null
  try {
    return checker(db, input.objectiveId, key)
  } catch {
    return null
  }
}

/** Same blocker (type + subject), only where the blocker path is allowed on both sides. */
function sameBlockerAsk(
  q: DecisionBriefing,
  other: { question: string; context?: string | null; options?: unknown; recommended_why?: string | null },
  self: { secretRequest?: boolean; kind?: RealDecisionKind | null; otherKind?: RealDecisionKind | null } = {},
): boolean {
  if (!blockerPathAllowed(q, { secretRequest: self.secretRequest, kind: self.kind })) return false
  if (!blockerPathAllowed(other, self.otherKind !== undefined ? { kind: self.otherKind } : {})) return false
  return sameBlocker(blockerKey(q), blockerKey(other))
}

/** Two asks whose kinds are both known and differ (deploy vs money) are never one question. */
function kindsClash(a: RealDecisionKind | null, b: RealDecisionKind | null): boolean {
  return !!a && !!b && a !== b && (isProtectedKind(a) || isProtectedKind(b))
}

/** Is a question the same ask as another: same blocker (type + subject), or the same words (card refs ignored)? */
function sameAsk(
  q: DecisionBriefing,
  other: { question: string; context?: string | null; options?: unknown; recommended_why?: string | null },
  self: { secretRequest?: boolean; kind?: RealDecisionKind | null; otherKind?: RealDecisionKind | null } = {},
): boolean {
  const otherKind = self.otherKind !== undefined ? self.otherKind : (other.context != null || other.options != null ? askableKind(other) : null)
  if (kindsClash(self.kind ?? null, otherKind)) return false
  return sameBlockerAsk(q, other, { ...self, otherKind }) || isSameQuestion(q.question, other.question)
}

interface DecidedRow {
  id: number
  question: string
  context: string
  options: string
  recommended_why: string | null
  chosen: string | null
  decision_note: string | null
}

function optionLabel(b: DecisionBriefing, key: string | null): string {
  if (!key) return ''
  const o = b.options.find(x => x.key === key)
  return o ? `${o.key} (${o.label})` : key
}

function parseOptions(raw: string): DecisionBriefing['options'] {
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

export function listDecisionRules(db: Database.Database, workspace: string | null, opts: { enabledOnly?: boolean } = {}): DecisionRuleView[] {
  initDecisionRulesSchema(db)
  const where: string[] = []
  const args: unknown[] = []
  if (workspace != null) {
    where.push('workspace = ?')
    args.push(workspace)
  }
  if (opts.enabledOnly) where.push('enabled = 1')
  const rows = db
    .prepare(`SELECT * FROM decision_rules ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT 500`)
    .all(...args) as Array<Omit<DecisionRuleView, 'enabled'> & { enabled: number }>
  return rows.map(r => ({ ...r, enabled: !!r.enabled }))
}

export function getDecisionRule(db: Database.Database, id: number): DecisionRuleView | null {
  initDecisionRulesSchema(db)
  const r = db.prepare('SELECT * FROM decision_rules WHERE id = ?').get(id) as (Omit<DecisionRuleView, 'enabled'> & { enabled: number }) | undefined
  return r ? { ...r, enabled: !!r.enabled } : null
}

/** Save a person's answer as a standing rule for the workspace. Replaces an older rule for the same question. */
export function saveDecisionRule(
  db: Database.Database,
  p: { workspace: string; question: string; answer: string; kind: RealDecisionKind | null; sourceDecisionId: number | null; createdBy: string },
): DecisionRuleView {
  initDecisionRulesSchema(db)
  const question = p.question.trim().slice(0, DECISION_RULE_LIMITS.questionMax)
  const answer = p.answer.trim().slice(0, DECISION_RULE_LIMITS.answerMax)
  const same = listDecisionRules(db, p.workspace, { enabledOnly: true }).find(r => isSameQuestion(r.question, question))
  if (same) {
    db.prepare("UPDATE decision_rules SET question = ?, answer = ?, kind = ?, source_decision_id = ?, created_by = ?, updated_at = datetime('now') WHERE id = ?")
      .run(question, answer, p.kind, p.sourceDecisionId, p.createdBy, same.id)
    return getDecisionRule(db, same.id) as DecisionRuleView
  }
  const info = db
    .prepare('INSERT INTO decision_rules (workspace, question, answer, kind, source_decision_id, created_by) VALUES (?, ?, ?, ?, ?, ?)')
    .run(p.workspace, question, answer, p.kind, p.sourceDecisionId, p.createdBy)
  return getDecisionRule(db, Number(info.lastInsertRowid)) as DecisionRuleView
}

export function updateDecisionRule(
  db: Database.Database,
  id: number,
  p: { question?: string; answer?: string; enabled?: boolean },
): DecisionRuleView | null {
  const cur = getDecisionRule(db, id)
  if (!cur) return null
  const question = typeof p.question === 'string' && p.question.trim() ? p.question.trim().slice(0, DECISION_RULE_LIMITS.questionMax) : cur.question
  const answer = typeof p.answer === 'string' && p.answer.trim() ? p.answer.trim().slice(0, DECISION_RULE_LIMITS.answerMax) : cur.answer
  const enabled = typeof p.enabled === 'boolean' ? (p.enabled ? 1 : 0) : (cur.enabled ? 1 : 0)
  db.prepare("UPDATE decision_rules SET question = ?, answer = ?, enabled = ?, updated_at = datetime('now') WHERE id = ?").run(question, answer, enabled, id)
  return getDecisionRule(db, id)
}

export function deleteDecisionRule(db: Database.Database, id: number): boolean {
  initDecisionRulesSchema(db)
  return db.prepare('DELETE FROM decision_rules WHERE id = ?').run(id).changes > 0
}

/** The worker / bot prompt lines: the workspace's saved answers. */
export function decisionRulesPromptLines(db: Database.Database, workspace: string | null, max = 20): string[] {
  if (!workspace) return []
  let rules: DecisionRuleView[]
  try {
    rules = listDecisionRules(db, workspace, { enabledOnly: true }).slice(0, max)
  } catch {
    return []
  }
  if (!rules.length) return []
  return [
    'Saved answers in this workspace (the person already decided these; follow them, do not ask again):',
    ...rules.map(decisionRuleLine),
  ]
}

/**
 * Has the card's owner bot already had its own turn at the review? True when a
 * review hand-back wake for this card ran to the end (`bot_card_wakes`, need
 * `review_handback`, status `done`). Read errors = false (the ask is handed back).
 */
function ownerBotReviewRan(db: Database.Database, objectiveId: number): boolean {
  try {
    return !!db
      .prepare("SELECT 1 FROM bot_card_wakes WHERE objective_id = ? AND need_kind = ? AND status = 'done' LIMIT 1")
      .get(objectiveId, REVIEW_HANDBACK_NEED)
  } catch {
    return false
  }
}

/**
 * Decide what happens to a raise. Pure reads; the caller writes the result.
 * `excludeId` skips one decision (the cleanup pass checks an existing row);
 * `olderOnly` merges it only into an OLDER open ask, so the first one asked stays.
 */
export function planRaise(
  db: Database.Database,
  input: RaisePlanInput,
  opts: {
    excludeId?: number;
    olderOnly?: boolean;
    owner?: CardOwnerOptions;
    grantExists?: ExistingGrantChecker | null;
    onShadow?: (s: RaiseShadow) => void;
    /** obj 905106: the trial merge rule is on for the workspace but did not cover this merge ask (it is asked as before). */
    onTrialRefusal?: (r: Extract<TrialCandidate, { ok: false }>) => void;
  } = {},
): RaisePlan {
  initDecisionRulesSchema(db)
  const b = input.briefing
  const q = b.question
  let kind = askableKind(b) ?? (input.secretRequest ? 'sign_in' : null)
  const exclude = opts.excludeId ?? -1

  // 0. obj 902830: an ask about server disk space folds into the ONE host-disk
  // decision the server raised; the card restarts on its own once space is back.
  if (isDiskSpaceAsk(b)) {
    const disk = openHostDiskDecisionIn(db, input.workspace)
    if (disk != null && disk !== exclude) {
      return {
        action: 'merged',
        existingId: disk,
        kind,
        text: `Not asked again: the server's disk-space decision #${disk} is already open. Cards waiting for disk restart on their own once space is back.`,
      }
    }
  }

  // 0b. obj 902837: "close this card?" when its pull request is already merged is
  // not a decision: the card is closed through the normal merged-PR flow.
  if (input.objectiveId != null && isCloseCardAsk(b)) {
    const pr = mergedPrOf(db, input.objectiveId)
    if (pr) {
      return {
        action: 'closed_merged',
        kind,
        chosen: null,
        pr,
        text: `Not asked: ${RAISE_POLICY_TEXT.closed_merged}. PR #${pr.number} (${pr.repo}) is merged, so card #${input.objectiveId} is closed through the normal merged-PR flow.`,
      }
    }
  }

  // 0c. obj 902837: review rounds used up / a review that could not verify goes
  // back to the card's owner bot. The owner bot raising it itself reaches a
  // person only for a money, legal or direction call. Only the QUESTION is read; a money, legal, destructive or deploy ask is that
  // ask (it reaches the person as before); and only when the owner bot can
  // actually be woken. "Merge without a verified review?" is a real merge
  // approval: handed back only until the owner bot's own review has run.
  if (input.objectiveId != null && isReviewExhaustedAsk(b) && !isProtectedKind(kind)) {
    const card = db.prepare('SELECT id, owner_bot, agent_context, workspace, assigned_user_id, created_by FROM objectives WHERE id = ?').get(input.objectiveId) as
      | { id: number; owner_bot: string | null; agent_context: string | null; workspace: string | null; assigned_user_id: number | null; created_by: number | null }
      | undefined
    const owner = card ? cardOwnerBot(card, db, opts.owner) : null
    const wakeable = !!card && !!owner && resolveCardWakeRoute(card, db, { chatBots: opts.owner?.chatBots }).ok
    const mergeAsk = isMergeWithoutReviewAsk(b)
    const ownerReviewed = mergeAsk && ownerBotReviewRan(db, input.objectiveId)
    if (mergeAsk && owner && wakeable) {
      // A merge over an unverified review is a real merge approval once the
      // owner bot has had its turn (it is the one asking, or its hand-back wake
      // ran): it reaches the person, as before this card.
      const raiser = input.agentSlug?.trim().toLowerCase() ?? ''
      if (ownerReviewed || (!!raiser && owner.slugs.includes(raiser))) kind = kind ?? 'direction'
    }
    if (owner && wakeable && !(mergeAsk && ownerReviewed)) {
      const raiser = input.agentSlug?.trim().toLowerCase() ?? ''
      const ownerAsks = !!raiser && owner.slugs.includes(raiser)
      if (!ownerAsks) {
        return {
          action: 'to_owner_bot',
          kind,
          chosen: null,
          ownerBot: owner.name,
          text: `Not asked: ${RAISE_POLICY_TEXT.to_owner_bot}. Handed to ${owner.name}, which owns card #${input.objectiveId}: it re-runs the worker with the findings, gives its own independent review, or requests a fresh one.`,
        }
      }
      if (!mergeAsk && !(kind && REVIEW_PERSON_KINDS.includes(kind))) {
        return {
          action: 'not_a_person_call',
          kind,
          chosen: null,
          text: `Not asked: ${RAISE_POLICY_TEXT.to_owner_bot}, and you own card #${input.objectiveId}. Read the pull request yourself and give your own independent review, send the findings back to the worker, or request a fresh AI review. Ask the person only for a money, legal or direction call.`,
        }
      }
    }
  }

  // 0d. obj 904834 (decision #2164): a card asking for GitHub access or a named
  // secret that the server can see it already has is not asked. Only the narrow
  // "missing access" asks `blockerKey` recognises; never a widening, a money /
  // legal / destructive / deploy ask, a sign-in the person must enter, or a
  // grant reported as broken. Not applied to the cleanup pass (`excludeId`).
  if (opts.excludeId == null) {
    const found = existingGrantFound(db, input, kind, opts.grantExists !== undefined ? opts.grantExists : existingGrantChecker)
    if (found) {
      return {
        action: 'not_a_person_call',
        kind,
        chosen: null,
        text: `Not asked: this access already exists. ${found} Carry on with the work and write one line on the card saying what you found. If a call still fails, report the exact command, status code and name instead of asking again; ask the person only for something that widens access.`,
      }
    }
  }

  // 1. merged: the same question is already open (same blocker, or same words).
  const open = db
    .prepare(
      `SELECT id, objective_id, loop_id, question, context, options, recommended_why FROM decisions
        WHERE state = 'open' AND incomplete = 0 AND workspace = ? AND id != ? AND question != ''${opts.olderOnly ? ' AND id < ?' : ''}
        ORDER BY id`,
    )
    .all(input.workspace, exclude, ...(opts.olderOnly ? [exclude] : [])) as OpenRow[]
  for (const o of open) {
    const sameTarget = (input.objectiveId != null && o.objective_id === input.objectiveId)
      || (input.objectiveId == null && input.loopId != null && o.objective_id == null && o.loop_id === input.loopId)
    // The kind of BOTH asks is checked before anything attaches (obj 902837 review).
    const oKind = askableKind({ question: o.question, context: o.context, options: parseOptions(o.options), recommended_why: o.recommended_why })
    if (kindsClash(kind, oKind)) continue
    const sim = questionSimilarity(q, o.question)
    const byBlocker = sameBlockerAsk(b, { question: o.question, context: o.context, options: parseOptions(o.options), recommended_why: o.recommended_why }, { secretRequest: input.secretRequest, kind, otherKind: oKind })
    if (byBlocker || sim >= (sameTarget ? SAME_TARGET_THRESHOLD : 0.7) || (sameTarget && q.trim().toLowerCase() === o.question.trim().toLowerCase())) {
      const where = o.objective_id != null ? `card #${o.objective_id}` : `loop L-${o.loop_id}`
      return {
        action: 'merged',
        existingId: o.id,
        kind,
        text: `Not asked again: the same question is already waiting as decision #${o.id} (${where}).`,
      }
    }
  }

  // 2. remembered: a saved answer covers it.
  const rule = listDecisionRules(db, input.workspace, { enabledOnly: true }).find(r => sameAsk(b, { question: r.question }, { secretRequest: input.secretRequest, kind, otherKind: r.kind }))
  if (rule) {
    return {
      action: 'remembered',
      kind,
      chosen: null,
      ruleId: rule.id,
      text: `Not asked: ${RAISE_POLICY_TEXT.remembered} (#${rule.id}): ${rule.answer}`,
    }
  }

  // 2b. obj 904838 covered_by_context: the workspace's own notes / event log
  // explicitly answer THIS question (cited). Never a floor kind, never against a
  // saved rule or a person's answer. Not run by the cleanup pass (excludeId).
  const ctxMode = opts.excludeId == null ? contextFilterMode(db) : 'off'
  if (ctxMode !== 'off') {
    const c = checkContext(db, { workspace: input.workspace, briefing: b, kind, secretRequest: input.secretRequest })
    if (c.settle) {
      const text = `Not asked: ${RAISE_POLICY_TEXT.covered_by_context}. Source: ${c.citation}. Follow it: go with ${optionLabel(b, c.chosen)}.`
      if (ctxMode === 'on') return { action: 'covered_by_context', kind, chosen: c.chosen, citation: c.citation, text }
      opts.onShadow?.({ action: 'covered_by_context', kind, chosen: c.chosen, citation: c.citation, text: `Shadow (nothing settled): would have said: ${text}` })
    }
  }

  // 3. answered_before: the same question was answered recently.
  if (!(kind && NO_IMPLICIT_REUSE.includes(kind))) {
    const decided = db
      .prepare(
        `SELECT id, question, context, options, recommended_why, chosen, decision_note FROM decisions
          WHERE state = 'decided' AND workspace = ? AND id != ? AND question != ''
            AND COALESCE(decided_at, updated_at) >= datetime('now', ?)
          ORDER BY id DESC LIMIT 300`,
      )
      .all(input.workspace, exclude, `-${ANSWERED_RECENTLY_DAYS} days`) as DecidedRow[]
    const prev = decided.find(d => sameAsk(b, { question: d.question, context: d.context, options: parseOptions(d.options), recommended_why: d.recommended_why }, { secretRequest: input.secretRequest, kind }))
    if (prev) {
      const prevBriefing: DecisionBriefing = { context: prev.context, question: prev.question, options: parseOptions(prev.options), recommended: '', recommended_why: prev.recommended_why ?? '' }
      const label = chosenLabel(prevBriefing, prev.chosen, prev.decision_note) ?? prev.chosen ?? ''
      const sameKey = prev.chosen && b.options.some(o => o.key === prev.chosen) && prevBriefing.options.find(o => o.key === prev.chosen)?.label.toLowerCase() === b.options.find(o => o.key === prev.chosen)?.label.toLowerCase()
      return {
        action: 'answered_before',
        kind,
        chosen: sameKey ? prev.chosen : null,
        previousId: prev.id,
        text: `Not asked: ${RAISE_POLICY_TEXT.answered_before} (decision #${prev.id}). The answer was: ${label}.`,
      }
    }
  }

  // 3a. obj 905106 trial_merge_rule: a bot's plain "merge this PR?" on a card it
  // owns, in a workspace whose trial switch is on, is not asked: the server
  // merges it (trial-merge-rule.ts re-checks everything at merge time). A PR the
  // rule does not cover goes on exactly as before. Switch off = one settings
  // read for the two trial workspaces, nothing for any other.
  if (opts.excludeId == null && input.objectiveId != null && isTrialRuleWorkspace(input.workspace) && !input.secretRequest && isMergeAsk(b) && !askableKind(b) && !isDirectionCall(briefingText(b))) {
    const t = trialMergeCandidate(db, { objectiveId: input.objectiveId, botSlug: input.agentSlug })
    if (t.ok) {
      return {
        action: 'trial_merge_rule',
        kind,
        chosen: null,
        trialMerge: t,
        text: `Not asked: ${RAISE_POLICY_TEXT.trial_merge_rule} (on until ${t.state.ends_at?.slice(0, 10)}). The server merges PR #${t.prNumber} (${t.repo}) now: squash, pinned to the reviewed commit, with CI, the hold label and the changed files re-checked first. If a check fails, the card says which one and nothing is merged. Do not merge it yourself.`,
      }
    }
    if (t.ruleOn) opts.onTrialRefusal?.(t)
  }

  // 3b. obj 904838 auto_merge_safe_pr: "merge this PR?" on a safe, reviewed PR
  // is not a person's call; the server merges it through the guarded merge
  // (decision-quiet-merge.ts). Any failed check there raises it to a person.
  const mergeMode = opts.excludeId == null ? autoMergeSafeMode(db) : 'off'
  if (mergeMode !== 'off') {
    const m = quietMergeCandidate(db, { objectiveId: input.objectiveId, briefing: b, secretRequest: input.secretRequest })
    if (m.ok) {
      const text = `Not asked: ${RAISE_POLICY_TEXT.auto_merge_safe_pr}. The server merges PR #${m.prNumber} (${m.repo}) quietly now: squash, pinned to the reviewed commit, with CI, conflicts and risk re-checked first. If any check fails, this is raised to a person instead. Do not merge it yourself.`
      if (mergeMode === 'on') return { action: 'auto_merge_safe_pr', kind, chosen: null, quietMerge: m, text }
      opts.onShadow?.({ action: 'auto_merge_safe_pr', kind, chosen: null, quietMerge: m, text: `Shadow (nothing merged): would have merged PR #${m.prNumber} (${m.repo}) quietly. Live CI and mergeability checks were not run.` })
    } else if (mergeMode === 'on' && !kind && input.objectiveId != null && isMergeAsk(b)) {
      // A merge that is NOT safe (failed / missing review, stale head, production
      // fix, reserved, not in review …) is a real call: it reaches a person.
      kind = 'direction'
    }
  }

  // obj 904838 (Operator's Dec 20 principle A): scoping, architecture, design and
  // system-tradeoff asks are real direction calls; with a Phase 2 switch ON they
  // reach a person instead of being defaulted below.
  if (!kind && (ctxMode === 'on' || mergeMode === 'on') && isDirectionCall(briefingText(b))) kind = 'direction'

  // 3c. obj 904839 trust_gate: the owner opened a gate for this (workspace,
  // agent, category, owner): settled with the recommended option, like a saved
  // answer. Never a floor kind / category. A merge ask settles only when the PR
  // passes the Phase 2 safe-PR checks, and then the guarded quiet merge runs it.
  if (opts.excludeId == null) {
    const t = openGateForRaise(db, { workspace: input.workspace, agentSlug: input.agentSlug, briefing: b, kind, secretRequest: input.secretRequest })
    if (t) {
      const merge = t.category === 'merge_pr' || isMergeAsk(b)
      const m = merge ? quietMergeCandidate(db, { objectiveId: input.objectiveId, briefing: b, secretRequest: input.secretRequest }) : null
      if (!merge || m?.ok) {
        const who = t.gate.opened_by ?? 'the owner'
        const text = m?.ok
          ? `Not asked: ${who} let ${t.gate.agent_slug} handle "${t.category}" asks (trust gate #${t.gate.id}). The server merges PR #${m.prNumber} (${m.repo}) quietly now, with CI, conflicts and risk re-checked first; if any check fails it is raised to a person. Do not merge it yourself.`
          : `Not asked: ${who} let ${t.gate.agent_slug} handle "${t.category}" asks (trust gate #${t.gate.id}). Go with ${optionLabel(b, t.chosen)}.`
        return {
          action: 'trust_gate',
          kind,
          chosen: m?.ok ? null : t.chosen,
          text,
          trustGate: { id: t.gate.id, category: t.category, ownerUserId: t.gate.owner_user_id },
          ...(m?.ok ? { quietMerge: m } : {}),
        }
      }
    }
  }

  // 4. the gate: only real calls reach a person.
  if (!kind) {
    return {
      action: 'not_a_person_call',
      kind: null,
      chosen: b.recommended || null,
      text: `Not asked: ${RAISE_POLICY_TEXT.not_a_person_call}. Went with ${optionLabel(b, b.recommended) || 'the recommended option'} because ${b.recommended_why || 'it was the recommendation'}.`,
    }
  }

  // 5. the cap per bot per workspace.
  const slug = input.agentSlug?.trim()
  if (slug) {
    const n = (db
      .prepare(
        `SELECT COUNT(*) AS n FROM decisions
          WHERE state = 'open' AND workspace = ? AND agent_slug = ? AND id != ?
            AND NOT (objective_id IS NOT NULL AND objective_id = ?)`,
      )
      .get(input.workspace, slug, exclude, input.objectiveId ?? -1) as { n: number }).n
    if (n >= DECISION_CAP_PER_BOT) {
      return {
        action: 'over_cap',
        kind,
        chosen: null,
        text: `Not asked: ${slug} already has ${n} questions waiting in this workspace (the cap is ${DECISION_CAP_PER_BOT}). Decide by default: take the safe path (no spending, sending, deploying, deleting or signing in on the person's behalf), carry on with what does not need it, and ask again once one of the waiting questions is answered.`,
      }
    }
  }
  return { action: 'raise', kind }
}

/** Bump a saved answer's use count (best effort). */
export function noteRuleUsed(db: Database.Database, ruleId: number): void {
  try {
    db.prepare("UPDATE decision_rules SET used_count = used_count + 1, last_used_at = datetime('now') WHERE id = ?").run(ruleId)
  } catch {
    /* best effort */
  }
}

/** One card line (activity_log) for a raise that was settled without asking. Best effort, never throws. */
export function logPolicyCardLine(
  db: Database.Database,
  p: { objectiveId: number | null; loopId: number | null; workspace: string; decisionId: number; action: RaisePolicyAction; text: string; agentSlug: string | null; question: string },
): void {
  try {
    const project = p.objectiveId != null
      ? ((db.prepare('SELECT project FROM objectives WHERE id = ?').get(p.objectiveId) as { project: string | null } | undefined)?.project || 'operationkit')
      : 'operationkit'
    db.prepare(
      `INSERT INTO activity_log (project, workspace, objective_id, event_type, title, detail, metadata)
       VALUES (?, ?, ?, 'decision', ?, ?, ?)`,
    ).run(
      project,
      p.workspace || null,
      p.objectiveId,
      `${p.agentSlug ? `${p.agentSlug}: ` : ''}${p.text}`.slice(0, 200),
      `Question: ${p.question}`.slice(0, 1000),
      JSON.stringify({ kind: p.action === 'merged' ? 'decision_merged' : 'decision_defaulted', policy: p.action, decision_id: p.decisionId, ...(p.loopId != null ? { loop_id: p.loopId } : {}) }),
    )
  } catch (err) {
    console.warn('[decision-raise-policy] could not write the card line:', err instanceof Error ? err.message : String(err))
  }
}

/**
 * obj 902656 — "apply this to similar ones". After the person answers, save the
 * answer as a standing rule for the workspace when `remember` is true, or when
 * it is not given and the ask is not about money or legal (`rememberByDefault`).
 * A Deny is never saved (it says no to THIS ask, not a rule). Best effort.
 */
export function maybeRememberAnswer(db: Database.Database, d: DecisionView, remember: unknown, by: string): DecisionRuleView | null {
  try {
    if (d.state !== 'decided' || !d.chosen || d.chosen === DENY_CHOICE || d.incomplete) return null
    if (!d.briefing.question.trim() || !d.workspace) return null
    const kind = askableKind(d.briefing)
    const on = typeof remember === 'boolean' ? remember : rememberByDefault(kind)
    if (!on) return null
    const label = chosenLabel(d.briefing, d.chosen, d.decision_note) ?? d.chosen
    const opt = d.briefing.options.find(o => o.key === d.chosen)
    const answer = opt?.next?.trim() ? `${label}. ${opt.next.trim()}` : label
    return saveDecisionRule(db, { workspace: d.workspace, question: d.briefing.question, answer, kind, sourceDecisionId: d.id, createdBy: by })
  } catch (err) {
    console.warn('[decision-raise-policy] could not save the answer as a rule:', err instanceof Error ? err.message : String(err))
    return null
  }
}
