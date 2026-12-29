/**
 * Decision rules: bots only ask a person real calls, never the same question
 * twice, and remember answers (obj 902656).
 *
 * Operator, 2026-12-08: "Decisions pile up so quickly and are repetitive ... I've
 * been going through decisions for 30 mins and the list is never ending." The
 * fix is a gate on RAISING a decision (server side, services/decision-raise-policy.ts),
 * not only words in a prompt. This file holds the pure rules both sides read.
 *
 * Before a decision reaches the person, in this order:
 *   1. merge     the same question is already open (same card or loop, or a
 *                near-identical question in the workspace) → no new ask, the
 *                existing one is returned.
 *   2. remembered a saved answer for this workspace matches → not asked; the
 *                worker follows the saved answer, and it is logged on the card.
 *   3. answered  the person answered the same question in the last
 *                `ANSWERED_RECENTLY_DAYS` → not asked; that answer is reused.
 *   4. gate      the ask names none of the real-decision kinds below → not
 *                asked; the worker takes its recommended option and keeps going
 *                ("I went with X because Y" on the card).
 *   5. cap       the bot already has `DECISION_CAP_PER_BOT` open asks in this
 *                workspace → not asked; the worker decides by default (the safe
 *                option for a money, legal, sign-in, destructive or deploy one).
 *
 * Nothing here answers a decision as the person: a decision that is not asked
 * is stored withdrawn with the reason, never `decided`.
 */
import { realDecisionKindInText, type RealDecisionKind } from './person-ask.js'
import { optionMentionsAccess } from './decision-access.js'

/** The kinds a worker or bot may ask a person about (the gate's allow list). */
export const ASKABLE_KINDS: readonly RealDecisionKind[] = ['money', 'legal', 'direction', 'sign_in', 'destructive', 'deploy']

/** Plain words for the prompt and the UI. */
export const ASKABLE_KINDS_TEXT =
  'spending money or a new cost; a legal or contract matter; a real change of direction or scope; a sign-in or access only the person can give; a destructive or irreversible step; deploying, or sending to outside people'

/** At most this many open asks per bot per workspace. */
export const DECISION_CAP_PER_BOT = 3

/** A question answered this recently is not asked again. */
export const ANSWERED_RECENTLY_DAYS = 30

/** Two questions are "the same" at or above this similarity. */
export const SAME_QUESTION_THRESHOLD = 0.7

/** Kinds whose answer is NOT saved as a standing rule unless the person ticks it. */
export const REMEMBER_OFF_BY_DEFAULT: readonly RealDecisionKind[] = ['money', 'legal']

/** Kinds a saved answer never settles on its own: the ask still reaches the person. */
export const NEVER_AUTO_APPLY: readonly RealDecisionKind[] = ['money', 'legal']

/** How a raise was settled, when it did not become a new open ask. */
export type RaisePolicyAction = 'merged' | 'remembered' | 'answered_before' | 'not_a_person_call' | 'over_cap' | 'to_owner_bot' | 'closed_merged' | 'covered_by_context' | 'auto_merge_safe_pr' | 'trust_gate' | 'trial_merge_rule'

export const RAISE_POLICY_TEXT: Record<RaisePolicyAction, string> = {
  merged: 'the same question is already waiting for an answer',
  remembered: 'a saved answer for this workspace covers it',
  answered_before: 'the same question was answered recently',
  not_a_person_call: 'it is not a call only a person can make',
  over_cap: `this bot already has ${DECISION_CAP_PER_BOT} questions waiting`,
  to_owner_bot: 'review rounds used up or a review that could not verify is the owner bot\'s to handle',
  closed_merged: 'closing a card whose pull request is merged is not a decision',
  covered_by_context: "the workspace's own notes already answer it",
  auto_merge_safe_pr: 'merging a safe, reviewed, green pull request is not a decision',
  trust_gate: 'the owner let this agent handle this kind of ask (a trust gate they opened)',
  trial_merge_rule: "a bot merges its own green, reviewed pull request under this workspace's trial merge rule",
}

/** The text of an ask, as the gate reads it. */
export interface AskTextInput {
  context?: string | null
  question?: string | null
  options?: unknown
  recommended_why?: string | null
}

function optionsText(options: unknown): string {
  if (options == null) return ''
  if (typeof options === 'string') return options
  try {
    return JSON.stringify(options)
  } catch {
    return ''
  }
}

/** Plain access words the gate reads as a sign-in / access call (on top of `realDecisionKindInText`). */
const ACCESS_WORDS = /\b(?:access|re-?connect(?:ed|ion)?|connect(?:ed|ion|s)?|permissions?)\b/i

/**
 * The real-decision kind an ask NAMES, or null when it names none. Unlike
 * `classifyPersonAsk`, an ask that names nothing is NOT a person call here:
 * that is the point of the gate.
 */
export function askableKind(a: AskTextInput): RealDecisionKind | null {
  const text = [a.context, a.question, optionsText(a.options), a.recommended_why].filter(Boolean).join('\n')
  const kind = realDecisionKindInText(text)
  if (kind && ASKABLE_KINDS.includes(kind)) return kind
  // Access is a sign-in call too: "Add Gmail read access, then re-run" names no
  // sign-in word, and an option that carries a Connect / Grant access action
  // (obj 902654) counts whatever its wording.
  if (Array.isArray(a.options) && a.options.some(o => o && typeof o === 'object' && optionMentionsAccess(o as { label: string; next: string }))) return 'sign_in'
  if (ACCESS_WORDS.test(text)) return 'sign_in'
  return null
}


/** Is the saved answer for this kind on by default? */
export function rememberByDefault(kind: RealDecisionKind | null): boolean {
  return !(kind && REMEMBER_OFF_BY_DEFAULT.includes(kind))
}

// ── question similarity (deterministic, no model) ────────────────────────────

const FILLER = new Set([
  'a', 'an', 'the', 'to', 'of', 'for', 'in', 'on', 'and', 'or', 'with', 'at', 'by', 'from', 'is', 'be', 'it', 'that', 'this',
  'should', 'shall', 'we', 'i', 'you', 'do', 'does', 'did', 'can', 'could', 'would', 'will', 'our', 'my', 'your', 'now',
  'please', 'ok', 'okay', 'go', 'ahead', 'want', 'us', 'me', 'are', 'was', 'what', 'which', 'how', 'whether',
])

function words(s: string): Set<string> {
  const out = new Set<string>()
  const norm = s.toLowerCase().replace(/[`'’"]/g, '').replace(/[^\p{L}\p{N}#]+/gu, ' ').trim()
  for (const raw of norm.split(' ')) {
    if (!raw || FILLER.has(raw)) continue
    out.add(raw.length > 3 && raw.endsWith('s') && !raw.endsWith('ss') ? raw.slice(0, -1) : raw)
  }
  return out
}

/**
 * obj 902837: the parts of a question that only say WHICH card, loop or
 * decision is asking ("for card #902801", "obj 902805", "L-31", "decision
 * #483"). The same blocker raised from another card is the same question, so
 * these never make two asks different. A PR number stays: PR 12 and PR 13 are
 * different questions.
 */
export function stripCardRefs(s: string): string {
  return String(s ?? '')
    .replace(/\b(?:cards?|obj(?:ective)?s?|decisions?)\s*(?:#\s*)?\d+\b/gi, ' ')
    .replace(/\bL-\d+\b/g, ' ')
    .replace(/#?\b\d{6,}\b/g, ' ')
}

/**
 * 0..1: how alike two questions are. Equal after normalising = 1; otherwise
 * the share of words in common. Questions that differ in a NUMBER ("PR 12" /
 * "PR 13", "#901" / "#902") are different questions → 0.
 */
export function questionSimilarity(a: string, b: string): number {
  const wa = words(stripCardRefs(a))
  const wb = words(stripCardRefs(b))
  if (wa.size === 0 || wb.size === 0) return 0
  const hasDigit = (t: string) => /\p{N}/u.test(t)
  for (const t of wa) if (hasDigit(t) && !wb.has(t)) return 0
  for (const t of wb) if (hasDigit(t) && !wa.has(t)) return 0
  let common = 0
  for (const t of wa) if (wb.has(t)) common++
  const score = common / (wa.size + wb.size - common)
  // Very short questions only match when every word matches.
  if (Math.min(wa.size, wb.size) < 3 && score < 1) return 0
  return score
}

export function isSameQuestion(a: string, b: string): boolean {
  return questionSimilarity(a, b) >= SAME_QUESTION_THRESHOLD
}

// ── the core question: blocker type + subject (obj 902837) ───────────────────

/**
 * Operator, 2026-12-11: the same question kept reaching him in new words from each
 * card or job run ("Connect GitHub for card #902801?", "GitHub access is
 * missing on #902805, can you grant it?", ~117 asks to unblock public PR 159).
 * Word overlap alone misses those. `blockerKey` names the BLOCKER an ask is
 * about — its type and its subject, never the card or the wording — so two
 * asks with the same key in a workspace are one question. Null = no known
 * blocker type; the word match still applies.
 */
export type BlockerType = 'github_access' | 'google_access' | 'secret' | 'pr_blocked'

const ACCESS_ASK = /\b(?:access|connect(?:ed|ion|s)?|re-?connect|token|credentials?|permissions?|scopes?|sign[- ]?in|log[- ]?in|grant(?:ed)?|authori[sz]e|oauth)\b/i
const GOOGLE_SERVICES = ['gmail', 'calendar', 'drive', 'docs', 'sheets', 'slides', 'forms'] as const
const SECRET_NAME = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:API_KEY|KEY|TOKEN|SECRET|PASSWORD|PAT))\b/
const PR_REF = /\b(public|private)?\s*(?:pull request|PR)\s*#?\s*(\d{1,5})\b/i
const PR_BLOCKED = /\b(?:unblock|blocked|blocking|stuck|codeql|code[- ]scanning|alerts?|failing|red|cannot merge|can't merge|won't merge|sync)\b/i
const REPO_REF = /\b([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)\b/

export interface BlockerKey {
  type: BlockerType
  subject: string
}

/**
 * obj 902837 review: a blocker match only counts when the ask is about a card
 * session or bot MISSING a login / access it should already have ("no GitHub
 * login", "cannot push", "gh not logged in", "needs Gmail read", "cannot see
 * secret NAME"). Read over the question and its context.
 */
const MISSING_ACCESS = /\b(?:no|missing|lacks?|lacking|without|cannot|can't|can ?not|could not|couldn't|unable to|not (?:logged|signed) in|not connected|disconnected|needs?|requires?|has no|have no|lost|expired|revoked|refused|denied|401|403|bad credentials|is missing|are missing)\b/i

/**
 * Asks that are NOT "this card is missing access it should have", even when they
 * name GitHub, Google or a secret: widening a bot's rights (merge rights or a
 * merge grant, Full access, admin, write / send rights), rotating or deleting a
 * secret, sending / spending / deleting, and sign-ins only the person can do
 * (their password, a 2FA / one-time code). Those never share a blocker key, so
 * they are never attached to, or answered from, a "connect access" ask.
 * Read over the QUESTION only: context often mentions what the card tried.
 */
const NOT_A_MISSING_ACCESS_ASK = /\b(?:merge (?:rights?|grants?|permissions?|access)|grants? #?\d|(?:a |the )?merge grant|full access|admin(?:istrator)?|owner (?:role|rights?)|widen|broaden|more (?:rights|access|permissions?|scopes?)|write (?:access|rights?|scope)|allow (?:it |dev |the bot |\w+ )?to (?:send|merge|deploy|delete|spend)|send(?:ing)?|not just drafts?|rotat(?:e|ed|ing|ion)|regenerat(?:e|ed|ing)|revok(?:e|ing)|delet(?:e|ed|ing)|remov(?:e|ing)|spend(?:ing)?|pay(?:ing|ment)?|billing|charge|deploy(?:ing)?|merg(?:e|ing) (?:it|the|this|pr|pull)|password|passcode|2fa|two[- ]factor|one[- ]time (?:code|password)|otp|verification code|your (?:own )?(?:login|sign[- ]?in|account|password)|sign in (?:as|with) your|log in (?:as|with) your)\b/i

export function blockerKey(a: { question?: string | null; context?: string | null }): BlockerKey | null {
  const q = stripCardRefs(a.question ?? '')
  const text = `${q}\n${stripCardRefs(a.context ?? '')}`
  // A PR the question names, with a blocker word: "Unblock public PR 159?".
  // Not an ask to merge / deploy / delete it, which is its own call.
  const pr = PR_REF.exec(q)
  if (pr && PR_BLOCKED.test(text) && !NOT_A_MISSING_ACCESS_ASK.test(q)) {
    return { type: 'pr_blocked', subject: `${(pr[1] ?? '').toLowerCase() === 'public' ? 'public#' : '#'}${pr[2]}` }
  }
  if (!ACCESS_ASK.test(q) && !SECRET_NAME.test(q)) return null
  if (NOT_A_MISSING_ACCESS_ASK.test(q)) return null
  if (!MISSING_ACCESS.test(text)) return null
  // A named secret the work needs (or cannot see).
  const secret = SECRET_NAME.exec(q)
  if (secret) return { type: 'secret', subject: secret[1] }
  if (!ACCESS_ASK.test(q)) return null
  if (/\bgithub\b|\bgh\b/i.test(q)) {
    const repo = REPO_REF.exec(q)?.[1]?.toLowerCase()
    return { type: 'github_access', subject: repo && !/^https?:/.test(repo) ? repo : 'github' }
  }
  const lower = q.toLowerCase()
  const svc = GOOGLE_SERVICES.find(s => new RegExp(`\\b${s}\\b`).test(lower)) ?? (/\bgoogle\b/.test(lower) ? 'google' : null)
  if (svc) return { type: 'google_access', subject: svc }
  return null
}

export function sameBlocker(a: BlockerKey | null, b: BlockerKey | null): boolean {
  return !!a && !!b && a.type === b.type && a.subject === b.subject
}

// ── asks that are not the person's: hand back, or settle by the normal flow ──

/**
 * obj 902837: an ask that only says the AI review ran out of rounds, could not
 * verify the work, or went stale. That is the card's OWNER BOT's job (re-run
 * the worker, do its own independent review, or request a fresh one), never a
 * question for the person on its own.
 */
const REVIEW_EXHAUSTED = /\b(?:out of (?:ai )?review rounds|(?:ai )?review rounds?(?: (?:are|is|were|was))? (?:used|spent|exhausted)|used (?:up )?(?:all |its |both |the )?(?:\d+ |two |2 )?(?:ai )?review rounds|review (?:cap|iteration cap)|iteration cap|(?:ai )?review (?:is |was |got )?blocked|reviewer[- ]unverifiable|review(?:er)? (?:could not|couldn't|cannot|can't) (?:verify|check)|could not (?:be )?verif(?:y|ied)|without (?:a |an )?verified (?:ai )?review|unverified (?:ai )?review|stale (?:ai )?(?:review )?(?:fail|verdict)|another (?:ai )?review (?:round|needs))\b/i

export function isReviewExhaustedAsk(a: { question?: string | null; context?: string | null }): boolean {
  // The QUESTION only (obj 902837 review): a deploy or money ask whose context
  // merely mentions "review blocked" is still that deploy or money ask.
  return REVIEW_EXHAUSTED.test(a.question ?? '')
}

/**
 * "Merge without a verified review?" is a real merge approval: it reaches the
 * person unless the card's owner bot has already given its own review.
 */
const MERGE_WITHOUT_REVIEW = /\b(?:merge|ship|land)\b[^?]*\b(?:without (?:a |an )?verified (?:ai )?review|unverified (?:ai )?review|anyway)\b/i

export function isMergeWithoutReviewAsk(a: { question?: string | null }): boolean {
  return MERGE_WITHOUT_REVIEW.test(a.question ?? '')
}

/**
 * obj 902837: "Close card #N (its PR is merged)?" is not a decision. Only the
 * QUESTION is read, and a question about closing a PR (not the card) is not it.
 */
const CLOSE_CARD_ASK = /\b(?:close (?:out )?(?:the |this |that )?(?:card|objective|it)\b|close[- ]out\b|mark (?:the |this |that )?(?:card |objective |it )?(?:as )?(?:done|complete|completed|finished)\b|move (?:the |this )?(?:card |it )?to done\b|sign[- ]?off (?:on )?(?:the |this )?(?:card|objective)\b)/i

export function isCloseCardAsk(a: { question?: string | null }): boolean {
  const q = a.question ?? ''
  return CLOSE_CARD_ASK.test(q) && !/\bclose (?:the |this |that )?(?:pull request|PR)\b/i.test(q)
}

// ── saved answers ("apply this to similar ones") ─────────────────────────────

export interface DecisionRuleView {
  id: number
  workspace: string
  /** The question this answer settles (matched by `isSameQuestion`). */
  question: string
  /** What workers do instead of asking, in plain words. */
  answer: string
  kind: RealDecisionKind | null
  source_decision_id: number | null
  created_by: string | null
  enabled: boolean
  /** How many asks it has settled since it was saved. */
  used_count: number
  last_used_at: string | null
  created_at: string
  updated_at: string
}

export const DECISION_RULE_LIMITS = { questionMax: 300, answerMax: 600 } as const

/** The worker-facing line for a saved answer. */
export function decisionRuleLine(r: Pick<DecisionRuleView, 'question' | 'answer' | 'id'>): string {
  return `- Q: ${r.question.trim()} → ${r.answer.trim()} (saved answer #${r.id})`
}

// ── grouping in Needs you ─────────────────────────────────────────────────────

/** The group a queued decision belongs to: its loop, else its card. */
export function decisionGroupKey(d: { objective_id: number | null; loop_id?: number | null }): string {
  if (d.loop_id != null) return `loop:${d.loop_id}`
  if (d.objective_id != null) return `card:${d.objective_id}`
  return 'none'
}

/** The marker on an answer held back so it is relayed together with the rest of its group. */
export const HELD_FOR_GROUP_PREFIX = 'Held: sent together with'
