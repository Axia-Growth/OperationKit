/**
 * Decision inbox Phase 2/3 (obj 904838): "does this need anyone at all?"
 *
 * Before a bot's ask becomes a Needs you decision, the raise gate
 * (`planRaise`, decision-raise-policy.ts) asks this module whether the
 * workspace's OWN context already answers it: the knowledge base (keyword
 * index, hard workspace filter — `searchKnowledgeForWorkspace`) and the
 * workspace's event-log memory file (`searchMemory`, never the restricted file,
 * never another workspace's file).
 *
 * Deterministic, no model: a passage answers THIS question only when it shares
 * most of the question's key words, says something decisive ("decided",
 * "always", "rule", "we chose" …), and names exactly ONE of the ask's options,
 * not negated. Two passages naming different options, a saved rule or a
 * person's earlier answer to a similar question that picked another option =
 * conflict → the ask is raised as today. No passage = raised as today.
 *
 * Never settled from context (the floor): money, legal, deploy, destructive
 * (which includes sends to outside people), sign-in / a secret form, and the
 * outbound_message / deploy categories. A direction call (scope, architecture,
 * design, a system tradeoff) settles only from an authoritative source: a
 * `decisions/` page or a decision / rule event in the log.
 *
 * Switch: `settings.decision_context_filter_enabled` — '1' on, 'shadow' logs
 * what it would have settled and settles nothing, anything else (no row) OFF.
 * Env `CC_DECISION_CONTEXT_FILTER` (0|1|shadow) wins.
 */
import path from 'path'
import type Database from 'better-sqlite3'
import { questionSimilarity, type DecisionBriefing, type RealDecisionKind } from '@operationkit/shared'
import { readSettingTrimmed } from '../lib/settings.js'
import { knowledgeBaseRoot } from '../lib/knowledge-base-root.js'
import { isValidWorkspaceSlug } from '../lib/kb-workspace-scope.js'
import { searchKnowledgeForWorkspace } from './knowledge-search.js'
import { searchMemory } from './memory-log/search.js'
import { decisionCategory, type DecisionCategory } from './decision-digest.js'

export type PolicyMode = 'off' | 'shadow' | 'on'

export const CONTEXT_FILTER_SETTING = 'decision_context_filter_enabled'
export const CONTEXT_FILTER_ENV = 'CC_DECISION_CONTEXT_FILTER'

/** '1' / 'on' / 'true' = on; 'shadow' = shadow; anything else (or no row) = off. */
export function parsePolicyMode(raw: string | null | undefined): PolicyMode {
  const v = (raw ?? '').trim().toLowerCase()
  if (v === 'shadow') return 'shadow'
  if (v === '1' || v === 'on' || v === 'true') return 'on'
  return 'off'
}

export function policyModeOf(db: Database.Database, setting: string, env: string): PolicyMode {
  const e = process.env[env]
  if (e != null && e.trim() !== '') return parsePolicyMode(e)
  try {
    return parsePolicyMode(readSettingTrimmed(db, setting))
  } catch {
    return 'off'
  }
}

export function contextFilterMode(db: Database.Database): PolicyMode {
  return policyModeOf(db, CONTEXT_FILTER_SETTING, CONTEXT_FILTER_ENV)
}

/** Kinds that never settle without a person. */
export const CONTEXT_FLOOR_KINDS: readonly RealDecisionKind[] = ['money', 'legal', 'deploy', 'destructive', 'sign_in']
/** Categories that never settle without a person. */
export const CONTEXT_FLOOR_CATEGORIES: readonly DecisionCategory[] = ['deploy', 'outbound_message']

/**
 * Operator's Dec 20 principle: scoping, architecture, design and system-tradeoff
 * asks are real direction calls. The shared `direction` pattern knows scope /
 * priority / strategy words; this adds the architecture words. Only read while
 * a Phase 2 switch is on, so switch-off behaviour is unchanged.
 */
const DIRECTION_CALL = /\b(?:architecture|architectural|design (?:choice|decision|direction|tradeoff)|system design|data model|schema design|trade-?offs?|which approach|approach should|scop(?:e|ing))\b/i

export function isDirectionCall(text: string): boolean {
  return DIRECTION_CALL.test(text)
}

export function briefingText(b: Pick<DecisionBriefing, 'context' | 'question' | 'options' | 'recommended_why'>): string {
  return [b.context, b.question, ...(b.options ?? []).map(o => `${o.label} ${o.next ?? ''}`), b.recommended_why].filter(Boolean).join('\n')
}

export function categoryOf(b: Pick<DecisionBriefing, 'question' | 'options'>): DecisionCategory {
  const q = decisionCategory(b.question ?? '')
  return q !== 'other' ? q : decisionCategory((b.options ?? []).map(o => o.label).join(' '))
}

// ── the passage matcher (pure) ───────────────────────────────────────────────

const STOP = new Set([
  'should', 'would', 'could', 'which', 'what', 'when', 'where', 'there', 'their', 'about', 'with', 'from', 'this', 'that',
  'these', 'those', 'have', 'into', 'your', 'them', 'they', 'will', 'just', 'than', 'then', 'also', 'only', 'more', 'most',
  'some', 'such', 'very', 'over', 'under', 'after', 'before', 'card', 'cards', 'please', 'want', 'okay', 'need', 'needs',
  'does', 'doing', 'done', 'make', 'take', 'keep', 'like', 'each', 'other', 'here', 'being', 'been', 'were', 'whether',
])

function stem(w: string): string {
  return w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w
}

/** Lowercase content words (≥ `min` chars, no filler), stemmed, in order, deduped. */
export function keyTerms(text: string, min = 4, max = 12): string[] {
  const out: string[] = []
  for (const raw of (text ?? '').toLowerCase().replace(/[`'’"]/g, '').split(/[^\p{L}\p{N}]+/u)) {
    if (raw.length < min || STOP.has(raw) || /^\d+$/.test(raw)) continue
    const t = stem(raw)
    if (!out.includes(t)) out.push(t)
    if (out.length >= max) break
  }
  return out
}

function wordSet(text: string): Set<string> {
  const s = new Set<string>()
  for (const raw of (text ?? '').toLowerCase().replace(/[`'’"]/g, '').split(/[^\p{L}\p{N}]+/u)) if (raw) s.add(stem(raw))
  return s
}

const DECISIVE = /\b(?:decided|decision|rule|always|never|policy|we chose|chose|choose|agreed|default|standing|go with|goes with|use|uses|prefer|preferred|approved|settled)\b/i
const NEGATION = /\b(?:not|never|don['’]?t|do not|no longer|avoid|instead of|rather than|stop)\s+(?:\S+\s+){0,2}$/i

/** Minimum share of the question's key words a passage must contain. */
export const QUESTION_COVERAGE = 0.6

export type PassageVerdict =
  | { answer: string; reason: string }
  | { answer: null; reason: string; ambiguous?: boolean }

function optionPhrase(label: string): string {
  return label.toLowerCase().replace(/[`'’"]/g, '').replace(/\s+/g, ' ').trim()
}

/** Where (char index) a passage names this option, or -1. */
function optionIndex(label: string, passage: string): number {
  const lower = passage.toLowerCase().replace(/[`'’"]/g, '').replace(/\s+/g, ' ')
  const phrase = optionPhrase(label)
  if (phrase.length >= 3) {
    const i = lower.indexOf(phrase)
    if (i >= 0) return i
  }
  const terms = keyTerms(label, 3)
  if (!terms.length) return -1
  const words = wordSet(passage)
  if (!terms.every(t => words.has(t))) return -1
  return lower.indexOf(terms[0].slice(0, Math.max(3, terms[0].length - 1)))
}

/**
 * Does this passage explicitly answer THIS question? Pure. An answer needs: the
 * question's key words (≥ 60 %, at least 2), a decisive word, and exactly one
 * option named, not negated. Two options named, or the one named negated =
 * ambiguous (never an answer).
 */
export function passageAnswer(b: Pick<DecisionBriefing, 'question' | 'options'>, passage: string): PassageVerdict {
  const q = keyTerms(b.question)
  if (q.length < 2) return { answer: null, reason: 'the question has too few key words to match safely' }
  const words = wordSet(passage)
  const covered = q.filter(t => words.has(t)).length
  if (covered < 2 || covered / q.length < QUESTION_COVERAGE) return { answer: null, reason: 'the passage is not about this question' }
  if (!DECISIVE.test(passage)) return { answer: null, reason: 'the passage does not state a decision' }
  const named = (b.options ?? []).map(o => ({ key: o.key, at: optionIndex(o.label, passage) })).filter(o => o.at >= 0)
  if (!named.length) return { answer: null, reason: 'the passage names none of the options' }
  if (named.length > 1) return { answer: null, ambiguous: true, reason: 'the passage names more than one option' }
  const lower = passage.toLowerCase().replace(/[`'’"]/g, '').replace(/\s+/g, ' ')
  if (NEGATION.test(lower.slice(Math.max(0, named[0].at - 40), named[0].at))) {
    return { answer: null, ambiguous: true, reason: 'the passage names the option only to rule it out' }
  }
  return { answer: named[0].key, reason: 'the passage states the decision and names one option' }
}

// ── context sources ──────────────────────────────────────────────────────────

export interface ContextPassage {
  source: 'kb' | 'memory'
  /** Path inside the knowledge base, or the event-log cite. */
  ref: string
  text: string
  /** A decisions/ page, or a decision / rule event: may settle a direction call. */
  authoritative: boolean
}

export type ContextLookup = (workspace: string, query: string) => ContextPassage[]

function kbPassages(workspace: string, query: string): ContextPassage[] {
  const root = knowledgeBaseRoot()
  return searchKnowledgeForWorkspace(query, workspace).map(h => {
    const rel = path.relative(root, h.path) || h.path
    return { source: 'kb' as const, ref: rel, text: h.snippet, authoritative: /(^|\/)decisions\//.test(rel) }
  })
}

function memoryPassages(workspace: string, query: string): ContextPassage[] {
  const terms = keyTerms(query, 4, 8).map(t => t.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean)
  if (!terms.length) return []
  // The workspace file only: never the restricted file, never another workspace.
  const r = searchMemory({ workspace, cards: { kind: 'all' }, restricted: false }, { q: terms.map(t => `"${t}"`).join(' OR '), syntax: 'fts', limit: 10 })
  return r.hits
    .filter(h => h.file === 'workspace')
    .map(h => ({
      source: 'memory' as const,
      ref: h.cite,
      text: `${h.title ?? ''} ${h.snippet ?? ''}`.trim(),
      authoritative: h.kind.startsWith('decision.') || h.kind.startsWith('rule.'),
    }))
}

/** The default lookup: KB keyword index + the workspace's memory file. Never throws. */
export const defaultContextLookup: ContextLookup = (workspace, query) => {
  if (!isValidWorkspaceSlug(workspace)) return []
  const out: ContextPassage[] = []
  try { out.push(...kbPassages(workspace, query)) } catch { /* no KB = no context */ }
  try { out.push(...memoryPassages(workspace, query)) } catch { /* no memory file = no context */ }
  return out
}

let lookupOverride: ContextLookup | null = null
/** Test hook: replace the lookup (null = the default). */
export function setContextLookupForTests(fn: ContextLookup | null): void {
  lookupOverride = fn
}

// ── the check planRaise calls ────────────────────────────────────────────────

export type ContextCheck =
  | { settle: true; chosen: string; citation: string; passage: ContextPassage }
  | { settle: false; reason: string; floor?: boolean; conflict?: boolean }

interface RuleLike { question: string; answer: string }
interface DecidedLike { question: string; options: string; chosen: string | null; decided_by: string | null }

function labelOf(b: Pick<DecisionBriefing, 'options'>, key: string): string {
  return b.options.find(o => o.key === key)?.label ?? key
}

/** Which of this ask's options does free text (a rule's answer) name? Null = none or several. */
function optionNamedIn(b: Pick<DecisionBriefing, 'options'>, text: string): string | null {
  const hits = b.options.filter(o => optionIndex(o.label, text) >= 0)
  return hits.length === 1 ? hits[0].key : null
}

/** A saved answer or a person's earlier answer to a similar question named a DIFFERENT option. */
const RELATED = 0.3

function conflictsWithPeople(db: Database.Database, workspace: string, b: DecisionBriefing, chosen: string): string | null {
  try {
    const rules = db.prepare('SELECT question, answer FROM decision_rules WHERE workspace = ? AND enabled = 1 ORDER BY id DESC LIMIT 500').all(workspace) as RuleLike[]
    for (const r of rules) {
      if (questionSimilarity(r.question, b.question) < RELATED) continue
      const named = optionNamedIn(b, r.answer)
      if (named && named !== chosen) return `a saved answer ("${r.answer.slice(0, 80)}") says ${labelOf(b, named)}`
    }
  } catch { /* no rules table = no conflict from rules */ }
  try {
    // Operator's typed words: a decision a PERSON answered (decided_by set, not the system).
    const rows = db.prepare(
      `SELECT question, options, chosen, decided_by FROM decisions
        WHERE workspace = ? AND state = 'decided' AND decided_by IS NOT NULL AND decided_by != '' AND decided_by != 'system'
        ORDER BY id DESC LIMIT 300`,
    ).all(workspace) as DecidedLike[]
    for (const d of rows) {
      if (!d.chosen || questionSimilarity(d.question, b.question) < RELATED) continue
      let label = d.chosen
      try {
        const opts = JSON.parse(d.options) as Array<{ key: string; label: string }>
        label = opts.find(o => o.key === d.chosen)?.label ?? d.chosen
      } catch { /* keep the key */ }
      const theirs = optionNamedIn(b, label)
      if (theirs && theirs !== chosen) return `a person answered a similar question with "${label}"`
    }
  } catch { /* unreadable = no conflict found here; the passages still decide */ }
  return null
}

function snippet(text: string, max = 240): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/**
 * Does the workspace's own context answer this ask? Reads only. Settles only
 * when every passage that answers names the SAME option, nothing names another,
 * no saved rule / person answer disagrees, and the ask is not a floor kind.
 */
export function checkContext(
  db: Database.Database,
  input: { workspace: string; briefing: DecisionBriefing; kind: RealDecisionKind | null; secretRequest?: boolean },
  lookup: ContextLookup = lookupOverride ?? defaultContextLookup,
): ContextCheck {
  const b = input.briefing
  if (input.secretRequest) return { settle: false, floor: true, reason: 'a secret form is always a person\'s' }
  if (input.kind && CONTEXT_FLOOR_KINDS.includes(input.kind)) return { settle: false, floor: true, reason: `a ${input.kind} ask always reaches a person` }
  const cat = categoryOf(b)
  if (CONTEXT_FLOOR_CATEGORIES.includes(cat)) return { settle: false, floor: true, reason: `a ${cat} ask always reaches a person` }
  if (b.options.length < 2) return { settle: false, reason: 'no options to choose between' }
  const direction = input.kind === 'direction' || isDirectionCall(briefingText(b))

  let passages: ContextPassage[]
  try {
    passages = lookup(input.workspace, [b.question, ...b.options.map(o => o.label)].join(' '))
  } catch {
    return { settle: false, reason: 'the workspace context could not be read' }
  }
  const answers: Array<{ key: string; passage: ContextPassage }> = []
  for (const p of passages) {
    const v = passageAnswer(b, p.text)
    if (v.answer) answers.push({ key: v.answer, passage: p })
    else if ('ambiguous' in v && v.ambiguous) return { settle: false, conflict: true, reason: `ambiguous context (${p.ref}): ${v.reason}` }
  }
  if (!answers.length) return { settle: false, reason: 'no passage in this workspace answers it' }
  const keys = new Set(answers.map(a => a.key))
  if (keys.size > 1) return { settle: false, conflict: true, reason: `the workspace context disagrees (${[...keys].map(k => labelOf(b, k)).join(' vs ')})` }
  const chosen = answers[0].key
  const pick = direction ? answers.find(a => a.passage.authoritative) : (answers.find(a => a.passage.authoritative) ?? answers[0])
  if (!pick) return { settle: false, reason: 'a direction call settles only from a decision page or a decision / rule event' }
  const people = conflictsWithPeople(db, input.workspace, b, chosen)
  if (people) return { settle: false, conflict: true, reason: `the context conflicts with ${people}` }
  const citation = `${pick.passage.source === 'kb' ? 'knowledge base' : 'event log'}: ${pick.passage.ref} — "${snippet(pick.passage.text)}"`
  return { settle: true, chosen, citation, passage: pick.passage }
}
