/**
 * Status claims in wake reports and summaries (obj 901976).
 *
 * Wake reports and card summaries said a PR was "green" or "mergeable" while a
 * check was still running, a check was red, the AI review said `ai: fail`, or
 * GitHub said `BLOCKED`. The words came from memory or an earlier run.
 *
 * The rule: a report may say green / mergeable only when a check made in the
 * SAME turn backs it, and it must show `ai: fail` and `BLOCKED` when those are
 * the current results. This file is the pure half:
 *
 *  - `STATUS_CLAIM_RULES` — the prompt lines (worker prompt, High Agency wake
 *    brief) that tell the writer the rule.
 *  - `findStatusClaims` / `statusRefsIn` — what a text claims, and which PRs or
 *    cards it names.
 *  - `guardStatusClaims` — given the facts read NOW (status-claims-check.ts),
 *    marks every claim no current check backs and appends one "Checked now"
 *    line per PR whose current result is not clean (`ai: fail`, `BLOCKED`, a red
 *    or pending check, or a check that could not be read).
 *
 * No IO here, so every case is a plain unit test.
 */

import { RELAYED_CLAIM_RULE_LINES } from '../lib/evidence-rules.js'

export const STATUS_CLAIM_RULES: readonly string[] = [
  '**Green and mergeable come from a check you make NOW.** Say a PR or card is "green", "passing", "mergeable" or "ready to merge" only when a check you ran in THIS turn shows it (`gh pr view <n> --json mergeStateStatus,statusCheckRollup` and the card\'s `ai_review_verdict`), never from memory, an earlier wake, an earlier summary or a card note.',
  'If that check shows anything failed, still running (pending), BLOCKED, or you could not read it, do NOT call it green or mergeable. Write the current result as it is: `CI: fail (<check>)`, `CI: pending`, `BLOCKED`, `ai: fail`, `ai: blocked`, or `not checked`.',
  'Always show `ai: fail` and `BLOCKED` in the report when those are the current results, even if everything else looks fine. The server re-checks every PR a report names and marks any claim the current state does not back.',
  // obj 904958: a conclusion somebody else reached is relayed with its source, never restated as fact.
  ...RELAYED_CLAIM_RULE_LINES,
]

/** One fact set for one PR, read now. `null` fields = could not be read. */
export interface StatusFacts {
  /** How the report names it, e.g. `PR #975` or `#901805`. */
  label: string
  /** OPEN | MERGED | CLOSED, or null when unreadable. */
  state: string | null
  /** green = every check passed; fail; pending; none = no checks reported; null = unreadable. */
  ci: 'green' | 'fail' | 'pending' | 'none' | null
  failed: string[]
  pending: string[]
  /** GitHub mergeStateStatus (CLEAN, BLOCKED, BEHIND, DIRTY, …), upper-case, or null. */
  merge: string | null
  /** The card's AI review verdict, or null when there is none. */
  ai: 'pass' | 'fail' | 'blocked' | null
  /** obj 904958: the runner stopped the card (time or cost limit) and nothing reviewed it: the plain sentence from shared `runStopOf`. */
  stop?: string | null
  /** Set when GitHub could not be read. */
  error?: string
}

/** obj 904958: `review_passed` and `merged` are conclusions a report repeats from someone else; they are checked against the server record like the rest. */
export type ClaimKind = 'green' | 'mergeable' | 'review_passed' | 'merged'

export interface StatusClaim {
  kind: ClaimKind
  /** The matched words as written. */
  text: string
  start: number
  end: number
  /** The line the claim sits on (refs are looked up there first). */
  line: string
  /** obj 904958: who the sentence says reached this conclusion ("the reviewer", "Example CTO"), or null when it names nobody. */
  source?: string | null
}

/** A reference to a PR or card the text names. */
export type StatusRef =
  | { kind: 'pr_url'; repo: string; number: number; text: string }
  | { kind: 'pr'; number: number; text: string }
  | { kind: 'card'; id: number; text: string }

// "green" and friends. Each pattern is a claim that the checks pass.
const GREEN_RE = /\b(?:all[- ]green|green|ci (?:is |was )?pass(?:es|ed|ing)?|(?:all )?checks? (?:are |have |all )?pass(?:es|ed|ing)?|all checks passed)\b/gi
// "mergeable" and friends.
const MERGEABLE_RE = /\b(?:mergeable|merge-?ready|ready (?:to|for) merge|clean to merge|ok to merge)\b/gi

// Words that turn a claim into its opposite or a non-claim when they come right before it.
// "not green", "isn't mergeable", "once green", "until it is green", "if CI passes" …
const NEGATION_BEFORE = /(?:\bnot|\bno longer|\bnever|n't|\bnor|\bonce|\buntil|\bbefore|\bwithout|\bif|\bwhen|\bunless)\s+(?:(?:yet|been|be|fully|actually|really|it|is|are|ci|the|pr|checks?|all)\s+)*["'`]?$/i
// Non-status uses of "green".
const GREEN_NOT_STATUS_AFTER = /^(?:-?field|house|light|ish|er|est|ville|wich|land|back)/i
// A "Checked now" footer the guard itself wrote (so a second pass replaces it).
const FOOTER_MARK = 'Checked now'
const NOTE_MARK = '[not confirmed now:'
// obj 904958: the mark on a conclusion repeated from someone else with no reading this turn.
const RELAYED_MARK = '[relayed'
// "review passed" and friends: a claim about the AI review verdict.
const REVIEW_PASSED_RE = /\b(?:(?:ai )?review(?:er)? (?:has |is |was |had )?(?:pass(?:ed|es)|approved(?: it)?)|pass(?:ed|es) (?:the |its |ai |an |a )*review|review verdict(?: is| was|:)? pass|approved by the (?:ai )?reviewer|ai: pass)\b/gi
// "merged": a claim that the PR is merged. Counted only next to a PR / card it names, or a named source.
const MERGED_RE = /\b(?:(?:is|was|were|are|has been|have been|been|already|got|now) merged|merged (?:to|into) (?:main|master))\b/gi

// Who the sentence says reached the conclusion. "I" / "we" is the writer's own claim, not a relay.
const SAID_RE = /((?:[\w#@'’-]+[ \t]+){0,3}[\w#@'’-]+)[ \t]+(?:has |had |have )?(?:said|says|say|reported|reports|confirmed|confirms|told (?:me|us)|noted|notes|stated|states|wrote|writes|claims|claimed|posted|verified|marked it|found)\b/i
const PER_RE = /\b(?:per|according to|as reported by|as confirmed by|as noted by|relayed from)[ \t]+((?:[\w#@'’-]+[ \t]*){1,5})/i
const SOURCE_FILLER = /^(?:and|but|so|that|then|because|since|as|while|also|when|where|which|,)\s+/i
const SOURCE_STOP = /(?:\s+(?:that|it|its|this|which|and|is|was|are|has|have|says?|said)\b|\s+#\d|[,:]).*$/i
const OWN_VOICE = /^(?:i|we|i've|we've|i have|we have|my|our)$/i

function sentenceAround(text: string, start: number, end: number): string {
  let s = start
  while (s > 0 && !/[.!?\n]/.test(text[s - 1])) s--
  let e = end
  while (e < text.length && !/[.!?\n]/.test(text[e])) e++
  return text.slice(s, e)
}

/**
 * obj 904958: the source a sentence attributes its conclusion to, or null.
 * "The reviewer said CI is green" → "the reviewer"; "CI green per Example CTO" →
 * "Example CTO"; "I confirmed …" → null (the writer's own claim).
 */
export function relayedSourceIn(sentence: string): string | null {
  const clean = (raw: string | undefined): string | null => {
    let w = (raw ?? '').trim()
    for (let i = 0; i < 4 && SOURCE_FILLER.test(w); i++) w = w.replace(SOURCE_FILLER, '')
    w = w.replace(SOURCE_STOP, '').replace(/[\s,.:;]+$/, '').trim()
    if (!w || OWN_VOICE.test(w) || /^(?:i|we)\b/i.test(w)) return null
    if (/^(?:it|this|that|they|he|she|which|who|nobody|no one|check|checks|a check i ran)$/i.test(w)) return null
    return w.slice(0, 60)
  }
  const per = PER_RE.exec(sentence)
  if (per) { const w = clean(per[1]); if (w) return w }
  const said = SAID_RE.exec(sentence)
  if (said) { const w = clean(said[1]); if (w) return w }
  return null
}

function lineAround(text: string, start: number, end: number): string {
  const ls = text.lastIndexOf('\n', start - 1) + 1
  const le = text.indexOf('\n', end)
  return text.slice(ls, le === -1 ? text.length : le)
}

/** Every green / mergeable claim in `text`, in order. Negated or conditional uses are skipped. */
export function findStatusClaims(text: string): StatusClaim[] {
  const out: StatusClaim[] = []
  const marks: [number, number][] = []
  for (const mark of [NOTE_MARK, RELAYED_MARK]) {
    for (let i = text.indexOf(mark); i !== -1; i = text.indexOf(mark, i + 1)) {
      const close = text.indexOf(']', i)
      marks.push([i, close === -1 ? text.length : close + 1])
    }
  }
  const scan = (re: RegExp, kind: ClaimKind) => {
    re.lastIndex = 0
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const start = m.index
      const end = start + m[0].length
      const before = text.slice(Math.max(0, start - 40), start)
      if (NEGATION_BEFORE.test(before)) continue
      if (kind === 'green' && /^green$/i.test(m[0]) && GREEN_NOT_STATUS_AFTER.test(text.slice(end, end + 6))) continue
      // Already marked by an earlier pass, or inside such a mark.
      const after = text.slice(end, end + 24).trimStart()
      if (after.startsWith(NOTE_MARK) || after.startsWith(RELAYED_MARK)) continue
      if (marks.some(([a, b]) => start >= a && start < b)) continue
      const line = lineAround(text, start, end)
      const source = relayedSourceIn(sentenceAround(text, start, end))
      // "merged" is an everyday word: it is a status claim only next to a PR / card it names, or a named source.
      if (kind === 'merged' && !source && statusRefsIn(line).length === 0) continue
      out.push({ kind, text: m[0], start, end, line, source })
    }
  }
  scan(GREEN_RE, 'green')
  scan(MERGEABLE_RE, 'mergeable')
  scan(REVIEW_PASSED_RE, 'review_passed')
  scan(MERGED_RE, 'merged')
  // Drop a claim nested inside another (e.g. "green" inside "all-green").
  out.sort((a, b) => a.start - b.start || b.end - a.end)
  return out.filter((c, i) => !out.some((o, j) => j !== i && o.start <= c.start && o.end >= c.end && (o.end - o.start) > (c.end - c.start)))
}

const PR_URL_RE = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/gi
const PR_WORD_RE = /\b(?:PRs?|pull request)\s*#?\s*(\d{1,6})\b/gi
const CARD_RE = /(?:\b(?:card|obj(?:ective)?|wake)\s*#?\s*|(?<![\w/#])#)(\d{1,7})\b/gi

/** PRs and cards named in `text` (deduplicated, in order of first mention). */
export function statusRefsIn(text: string): StatusRef[] {
  const out: StatusRef[] = []
  const seen = new Set<string>()
  const push = (key: string, ref: StatusRef) => {
    if (seen.has(key)) return
    seen.add(key)
    out.push(ref)
  }
  // Mask the URLs first so their "/pull/975" is not read again as a card or PR word.
  let masked = text
  PR_URL_RE.lastIndex = 0
  for (let m = PR_URL_RE.exec(text); m; m = PR_URL_RE.exec(text)) {
    push(`url:${m[1].toLowerCase()}#${m[2]}`, { kind: 'pr_url', repo: m[1], number: Number(m[2]), text: m[0] })
    masked = masked.slice(0, m.index) + ' '.repeat(m[0].length) + masked.slice(m.index + m[0].length)
  }
  // "PR #975" — and blank it so CARD_RE does not read "#975" as a card too.
  PR_WORD_RE.lastIndex = 0
  let masked2 = masked
  for (let m = PR_WORD_RE.exec(masked); m; m = PR_WORD_RE.exec(masked)) {
    push(`pr:${m[1]}`, { kind: 'pr', number: Number(m[1]), text: m[0] })
    masked2 = masked2.slice(0, m.index) + ' '.repeat(m[0].length) + masked2.slice(m.index + m[0].length)
  }
  CARD_RE.lastIndex = 0
  for (let m = CARD_RE.exec(masked2); m; m = CARD_RE.exec(masked2)) {
    push(`card:${m[1]}`, { kind: 'card', id: Number(m[1]), text: m[0].trim() })
  }
  return out
}

/** Does the current state back this kind of claim? */
export function claimBacked(kind: ClaimKind, f: StatusFacts): boolean {
  // obj 904958: "review passed" is backed only by the card's own stored verdict (the server record), and never under a runner stop.
  if (kind === 'review_passed') return f.ai === 'pass' && !f.stop
  if (kind === 'merged') return !f.error && f.state === 'MERGED'
  if (f.error || f.state == null) return false
  if (f.ai === 'fail' || f.ai === 'blocked' || f.stop) return false
  // A merged PR's checks were what they were; only a red/pending check still contradicts "green".
  if (kind === 'green') return f.ci === 'green'
  if (f.state === 'MERGED') return f.ci === 'green' || f.ci === 'none'
  if (f.state !== 'OPEN') return false
  return f.ci === 'green' && (f.merge === 'CLEAN' || f.merge === 'HAS_HOOKS')
}

/** True when a report about this PR must say something is wrong. */
export function factsNeedShowing(f: StatusFacts): boolean {
  if (f.error || f.state == null) return true
  if (f.ai === 'fail' || f.ai === 'blocked' || f.stop) return true
  if (f.state === 'OPEN' && (f.ci === 'fail' || f.ci === 'pending' || f.ci == null)) return true
  if (f.state === 'OPEN' && f.merge === 'BLOCKED') return true
  return false
}

/**
 * obj 904958: the `ai:` part of the line. A runner stop (time limit, cost
 * limit) is not a review verdict: it reads `ai: not reviewed (<the stop>)`,
 * never `ai: blocked`. A real `fail` under a stop is still written.
 */
function aiPart(f: StatusFacts): string {
  if (!f.stop) return `ai: ${f.ai ?? 'none'}`
  const stop = f.stop.replace(/\s*Not reviewed\.\s*$/, '').replace(/\.$/, '')
  return f.ai === 'fail' ? `ai: fail · ${stop}` : `ai: not reviewed (${stop})`
}

/** One short line of the current result, e.g. `CI: pending (gate) · BLOCKED · ai: fail`. */
export function describeFacts(f: StatusFacts): string {
  if (f.error || f.state == null) return `not checked (GitHub could not be read${f.error ? `: ${f.error.slice(0, 80)}` : ''})${f.ai || f.stop ? ` · ${aiPart(f)}` : ''}`
  const parts: string[] = []
  if (f.state !== 'OPEN') parts.push(f.state.toLowerCase())
  if (f.ci === 'green') parts.push('CI: green')
  else if (f.ci === 'fail') parts.push(`CI: fail${f.failed.length ? ` (${f.failed.slice(0, 3).join(', ')})` : ''}`)
  else if (f.ci === 'pending') parts.push(`CI: pending${f.pending.length ? ` (${f.pending.slice(0, 3).join(', ')})` : ''}`)
  else if (f.ci === 'none') parts.push('CI: no checks reported')
  else parts.push('CI: not checked')
  if (f.state === 'OPEN' && f.merge) parts.push(f.merge)
  parts.push(aiPart(f))
  return parts.join(' · ')
}

export interface GuardResult {
  text: string
  changed: boolean
  /** Claims no current check backs. */
  unbacked: { claim: string; subjects: string[]; why: string; relayed_from?: string | null }[]
  /** Labels of PRs shown in the "Checked now" footer. */
  shown: string[]
}

/**
 * Which facts a claim is about: the PRs / cards named on its own line, else the
 * report's default subject (the card's own PR), else every PR the report names.
 * An empty list means nothing was checked for it, which never backs a claim.
 */
function subjectsFor(claim: StatusClaim, factsByRefText: Map<string, StatusFacts>, all: StatusFacts[], fallback: StatusFacts | null): StatusFacts[] {
  const onLine: StatusFacts[] = []
  for (const ref of statusRefsIn(claim.line)) {
    const f = factsByRefText.get(refKey(ref))
    if (f && !onLine.includes(f)) onLine.push(f)
  }
  if (onLine.length) return onLine
  if (fallback) return [fallback]
  return all
}

export function refKey(ref: StatusRef): string {
  if (ref.kind === 'pr_url') return `url:${ref.repo.toLowerCase()}#${ref.number}`
  if (ref.kind === 'pr') return `pr:${ref.number}`
  return `card:${ref.id}`
}

function stripOldFooter(text: string): string {
  const i = text.indexOf(`\n\n${FOOTER_MARK} (`)
  return i === -1 ? text : text.slice(0, i)
}

/**
 * Mark the claims no current check backs and show what is current.
 *
 * `facts` maps a ref key (`refKey`) to what was read NOW. `own` is the card's own
 * PR, used for a claim that names nothing. `checkedAt` goes in the footer so the
 * reader can see the check is from this turn.
 *
 * Text with no claims and no not-clean PR comes back unchanged.
 */
export function guardStatusClaims(
  input: string,
  facts: Map<string, StatusFacts>,
  opts: { own?: StatusFacts | null; checkedAt?: string } = {},
): GuardResult {
  const text = stripOldFooter(input)
  const unique = [...new Set(facts.values())]
  if (opts.own && !unique.includes(opts.own)) unique.unshift(opts.own)
  const claims = findStatusClaims(text)
  const unbacked: GuardResult['unbacked'] = []
  const inserts: { at: number; note: string }[] = []
  for (const c of claims) {
    const subjects = subjectsFor(c, facts, unique, opts.own ?? null)
    const bad = subjects.length === 0 ? [] : subjects.filter(f => !claimBacked(c.kind, f))
    if (subjects.length && bad.length === 0) continue
    // obj 904958: "review passed" / "merged" with nothing to read it against and no named source is left alone (a card with no PR).
    if (subjects.length === 0 && !c.source && (c.kind === 'review_passed' || c.kind === 'merged')) continue
    const why = subjects.length === 0
      ? 'no check made now'
      : bad.map(f => `${f.label}: ${describeFacts(f)}`).join('; ')
    // obj 904958: a conclusion the sentence attributes to someone else, or a
    // "review passed" / "merged" nobody read this turn, is RELAYED: it is marked
    // with who said it instead of standing as fact.
    const relayed = !!c.source || c.kind === 'review_passed' || c.kind === 'merged'
    unbacked.push({ claim: c.text, subjects: (bad.length ? bad : subjects).map(f => f.label), why, ...(relayed ? { relayed_from: c.source ?? null } : {}) })
    inserts.push({
      at: c.end,
      note: relayed
        ? ` ${RELAYED_MARK} from ${c.source ?? 'a source not stated'}, not a reading from this turn: ${why}]`
        : ` ${NOTE_MARK} ${why}]`,
    })
  }
  let out = text
  for (const ins of inserts.sort((a, b) => b.at - a.at)) out = out.slice(0, ins.at) + ins.note + out.slice(ins.at)

  const show = unique.filter(factsNeedShowing)
  if (show.length) {
    const when = opts.checkedAt ? ` (${opts.checkedAt})` : ' (this turn)'
    const lines = show.map(f => `- ${f.label}: ${describeFacts(f)}`)
    out = `${out.replace(/\s+$/, '')}\n\n${FOOTER_MARK}${when}:\n${lines.join('\n')}`
  }
  return { text: out, changed: out !== input, unbacked, shown: show.map(f => f.label) }
}

/** Normalise a statusCheckRollup into the CI part of StatusFacts. */
export function ciFromRollup(rollup: unknown): Pick<StatusFacts, 'ci' | 'failed' | 'pending'> {
  const rows = Array.isArray(rollup) ? rollup as Record<string, unknown>[] : []
  const failed: string[] = []
  const pending: string[] = []
  for (const c of rows) {
    const name = String(c.name ?? c.context ?? 'check').slice(0, 60)
    const done = String(c.conclusion ?? c.state ?? '').toUpperCase()
    const status = String(c.status ?? '').toUpperCase()
    if (['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(done)) continue
    else if (done === '' || done === 'PENDING' || done === 'EXPECTED' || (status && status !== 'COMPLETED')) pending.push(name)
    else failed.push(name)
  }
  const ci: StatusFacts['ci'] = rows.length === 0 ? 'none' : failed.length ? 'fail' : pending.length ? 'pending' : 'green'
  return { ci, failed: failed.slice(0, 10), pending: pending.slice(0, 10) }
}
