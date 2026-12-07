/**
 * Review rubric when a card has none locked (obj 901460).
 *
 * The AI reviewer grades against `objectives.acceptance_criteria`. The rubric is normally
 * written by the reviewer itself on iteration 1 (POST /api/internal/reviews/:id/criteria),
 * or pre-supplied by a delegator. When neither happened — the iteration-1 reviewer died or
 * skipped the POST, so iteration 2+ was told to LOAD a rubric that was never locked — the
 * GET returned `{criteria: null}` and the reviewer gave up as `blocked` with no usable
 * verdict (#901330, PR 871: three reviews, three `criteria: null`).
 *
 * `ensureReviewRubric` closes that hole: a card with no (or an empty) locked rubric gets a
 * short rubric DERIVED from its own title / description / completion goal, locked the same
 * way the reviewer's POST locks it. When the card text is too thin to grade against, it
 * returns a plain `reason` instead — never a silent null.
 *
 * Deterministic, no model call: the derivation only restates what the card already asks for.
 */
import type Database from 'better-sqlite3'
import type { AcceptanceCriterion } from '@operationkit/shared'

export interface RubricCardText {
  title?: string | null
  description?: string | null
  completion_goal?: string | null
}

export type DerivedRubric =
  | { criteria: AcceptanceCriterion[]; reason?: undefined }
  | { criteria: null; reason: string }

export type EnsuredRubric =
  | { criteria: AcceptanceCriterion[]; source: 'locked' | 'derived' | 'relocked'; reason?: undefined }
  | { criteria: null; source: 'none'; reason: string }

/** Most criteria a derived rubric carries (the reviewer's own range is 3-7). */
export const MAX_DERIVED_CRITERIA = 6
const MAX_CRITERION_CHARS = 300

/** Parse a stored rubric. Anything unparseable, non-array or empty counts as NOT locked. */
export function parseLockedCriteria(raw: unknown): AcceptanceCriterion[] {
  if (Array.isArray(raw)) return raw as AcceptanceCriterion[]
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? (v as AcceptanceCriterion[]) : []
  } catch {
    return []
  }
}

export function hasLockedCriteria(raw: unknown): boolean {
  return parseLockedCriteria(raw).length > 0
}

// ─── Placeholder / near-empty rubric refusal + one re-lock (obj 901972) ──────────────────
//
// Reviewers locked placeholder rubrics as the grading bar (a criterion `test1` reading
// "simple test" on #719986, #900613, #901466 and #901519), and three of the four then PASSED
// against it. A lock is now refused until every criterion is a real, checkable statement and
// the rubric shares words with the card it grades. A placeholder that is ALREADY stored is not
// treated as a lock: it may be replaced, and so may a real-looking rubric when the reviewer
// asks for it with a reason. Either way a card gets exactly ONE re-lock
// (`objectives.acceptance_criteria_relocks`); after that the usual lock rules apply.

/** How many times a locked rubric may be replaced on one card. */
export const MAX_RUBRIC_RELOCKS = 1
/** A criterion needs at least this many words and characters to be checkable. */
export const MIN_CRITERION_WORDS = 4
export const MIN_CRITERION_CHARS = 20

export interface RubricProblem {
  /** The criterion id, or undefined for a problem with the rubric as a whole. */
  id?: string
  problem: string
}

export interface RubricQuality {
  ok: boolean
  problems: RubricProblem[]
}

// A whole criterion that is only a stand-in word ("test", "simple test", "TODO 2", "...").
const PLACEHOLDER_ONLY =
  /^(?:(?:a|an|the|simple|basic|quick|sample|dummy|example|some)\s+)*(?:tests?|testing|todo|tbd|tba|placeholder|example|sample|dummy|foo|bar|baz|qux|asdf\w*|qwerty|x+|y+|z+|n\/?a|none|null|undefined|criteri(?:on|a)|check|item|thing|stuff|works?|it works|done|ok(?:ay)?|pass(?:es)?|yes|lorem ipsum.*|\.{2,}|-+|\?+)(?:\s*#?\d+)?\s*[.!]?$/i
// A stand-in is a word or two. Longer text is never tested against PLACEHOLDER_ONLY, so a
// long criterion cannot make it backtrack (CodeQL js/polynomial-redos, obj 902541); a long
// "lorem ipsum ..." is still caught by hasTemplateMarker below.
const PLACEHOLDER_MAX_CHARS = 64
// Template / filler markers that never belong in a locked bar, wherever they appear:
//   "lorem ipsum" as words; `[tbd …]`, `[todo …]`, `[to be filled …]`, `[fill in …]`,
//   `[fill me in …]`, `[placeholder …]`, `[criterion …]`; `<criterion>`, `<tbd>`, `<todo>`,
//   `<placeholder>`, `<fill …>`; `{{…}}` with no brace inside. Matched by a single
// linear scan (hasTemplateMarker), not a regex: the old one-regex form could backtrack
// on long runs of `[` / `<fill` / `{{` (CodeQL js/polynomial-redos, obj 902562).
const LOREM_IPSUM = /\blorem ipsum\b/i
const BRACKET_MARKERS = ['tbd', 'todo', 'to be filled', 'fill in', 'fill me in', 'placeholder', 'criterion'] as const
const ANGLE_EXACT_MARKERS = ['criterion', 'tbd', 'todo', 'placeholder'] as const

/** ASCII-only lower case of one UTF-16 unit, so indices never move (the old regex's `i` had no `u`). */
function lowerAt(s: string, i: number): string {
  const c = s.charCodeAt(i)
  return c >= 65 && c <= 90 ? String.fromCharCode(c + 32) : s[i]
}

function startsWithAt(s: string, i: number, word: string): boolean {
  if (i + word.length > s.length) return false
  for (let k = 0; k < word.length; k++) if (lowerAt(s, i + k) !== word[k]) return false
  return true
}

const isSpace = (ch: string) => /\s/.test(ch)

/** True when `text` holds a template marker (see above). O(n) in the length of `text`. */
export function hasTemplateMarker(text: string): boolean {
  if (LOREM_IPSUM.test(text)) return true
  const n = text.length
  const lastCloseBracket = text.lastIndexOf(']')
  const lastCloseAngle = text.lastIndexOf('>')
  // nextBrace[i] = index of the first `{` or `}` at or after i (n when none).
  const nextBrace = new Int32Array(n + 1)
  nextBrace[n] = n
  for (let i = n - 1; i >= 0; i--) nextBrace[i] = text[i] === '{' || text[i] === '}' ? i : nextBrace[i + 1]
  for (let i = 0; i < n; i++) {
    const ch = text[i]
    if (ch === '[' || ch === '<') {
      // Skip whitespace; each run is walked once (a `[` / `<` ends it).
      let j = i + 1
      while (j < n && isSpace(text[j])) j++
      if (ch === '[') {
        for (const w of BRACKET_MARKERS) {
          if (startsWithAt(text, j, w) && lastCloseBracket >= j + w.length) return true
        }
      } else {
        for (const w of ANGLE_EXACT_MARKERS) {
          if (startsWithAt(text, j, w) && text[j + w.length] === '>') return true
        }
        if (startsWithAt(text, j, 'fill') && lastCloseAngle >= j + 4) return true
      }
    } else if (ch === '{' && text[i + 1] === '{') {
      const k = nextBrace[i + 2]
      if (k < n - 1 && text[k] === '}' && text[k + 1] === '}') return true
    }
  }
  return false
}

// Words that say nothing about WHAT a card asks for, so sharing them with the card proves nothing.
const STOPWORDS = new Set((
  'about above after again also always another because been before being below between both ' +
  'card cards change changes check checks code could does doing done each every from have having ' +
  'into just make makes made more most must need needs only other over same should shown shows ' +
  'some such test tests tested testing than that their them then there these they this those ' +
  'through under until very want were what when where which while will with within without work ' +
  'works would your able added adds pass passes passing true false thing things simple basic ' +
  'example sample dummy placeholder criterion criteria item items stuff properly correctly'
).split(/\s+/))

function contentWords(text: string): Set<string> {
  const out = new Set<string>()
  for (const w of text.toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? []) {
    if (!STOPWORDS.has(w)) out.add(w.length > 5 ? w.slice(0, 5) : w)
  }
  return out
}

/**
 * Pure: is this rubric a real, checkable bar, or a placeholder / near-empty one?
 * When `card` is given and has enough text of its own, at least one criterion must share a
 * content word with the card's title / description / completion goal ("taken from the card").
 */
export function rubricQuality(criteria: AcceptanceCriterion[], card?: RubricCardText | null): RubricQuality {
  const problems: RubricProblem[] = []
  if (!Array.isArray(criteria) || criteria.length === 0) {
    return { ok: false, problems: [{ problem: 'the rubric has no criteria' }] }
  }
  const seen = new Map<string, string>()
  for (const c of criteria) {
    const id = typeof c?.id === 'string' ? c.id : undefined
    const text = (typeof c?.criterion === 'string' ? c.criterion : '').replace(/\s+/g, ' ').trim()
    const words = text.split(' ').filter(Boolean).length
    if (!text) {
      problems.push({ id, problem: 'the criterion text is empty' })
      continue
    }
    if ((text.length <= PLACEHOLDER_MAX_CHARS && PLACEHOLDER_ONLY.test(text)) || (id && text.toLowerCase() === id.toLowerCase().replace(/[-_]+/g, ' '))) {
      problems.push({ id, problem: `"${text}" is a placeholder, not a checkable statement` })
      continue
    }
    if (hasTemplateMarker(text)) {
      problems.push({ id, problem: `"${text}" still holds a template marker` })
      continue
    }
    if (words < MIN_CRITERION_WORDS || text.length < MIN_CRITERION_CHARS) {
      problems.push({
        id,
        problem: `"${text}" is too short to check (needs at least ${MIN_CRITERION_WORDS} words and ${MIN_CRITERION_CHARS} characters saying what must be true)`,
      })
      continue
    }
    const key = text.toLowerCase()
    const dup = seen.get(key)
    if (dup !== undefined) {
      problems.push({ id, problem: `repeats criterion ${dup || 'above'} word for word` })
      continue
    }
    seen.set(key, id ?? '')
  }

  if (problems.length === 0 && card) {
    const cardWords = contentWords([card.title, card.description, card.completion_goal].filter(Boolean).join('\n'))
    if (cardWords.size >= 3) {
      const shares = criteria.some((c) => [...contentWords(String(c.criterion ?? ''))].some((w) => cardWords.has(w)))
      if (!shares) {
        problems.push({
          problem: 'no criterion uses any word from the card title, description or completion goal: write the criteria from what the card asks for',
        })
      }
    }
  }
  return { ok: problems.length === 0, problems }
}

/** One line a reviewer (or a log) can read: every problem, criterion id first. */
export function describeRubricProblems(problems: RubricProblem[]): string {
  return problems.map((p) => (p.id ? `${p.id}: ${p.problem}` : p.problem)).join('; ')
}

/**
 * A stored rubric that is a real lock: parseable, non-empty AND not a placeholder.
 * A placeholder that is stored is replaceable (it uses the card's one re-lock).
 */
export function hasUsableLockedCriteria(raw: unknown, card?: RubricCardText | null): boolean {
  const locked = parseLockedCriteria(raw)
  return locked.length > 0 && rubricQuality(locked, card).ok
}

/** Audit a rubric replacement: the old bar, the new bar and why. Never throws. */
export function recordRubricRelock(
  db: Database.Database,
  objectiveId: number,
  info: { previous: AcceptanceCriterion[]; next: AcceptanceCriterion[]; reason: string; by: 'reviewer' | 'server' },
): void {
  try {
    // Project + workspace come from the card row itself (never a literal fallback workspace).
    db.prepare(
      `INSERT INTO activity_log (project, workspace, objective_id, event_type, title, detail, metadata)
       SELECT COALESCE(project, ''), workspace, id, 'decision', ?, ?, ? FROM objectives WHERE id = ?`,
    ).run(
      'Review rubric re-locked (the one re-lock this card gets)',
      info.reason,
      JSON.stringify({ kind: 'rubric_relocked', by: info.by, previous: info.previous, next: info.next }),
      objectiveId,
    )
  } catch (err) {
    console.warn(`[review-rubric] obj ${objectiveId}: could not record the re-lock — ${(err as Error).message}`)
  }
}

// A rubric must grade the deliverable, never PR lifecycle (the review IS the gate those
// steps pass through — same rule the reviewer prompt gives a model-written rubric) or the
// card's process/guard-rail lines.
const LIFECYCLE_OR_PROCESS =
  /\bpull request\b|\bPR\s+(?:is\s+)?(?:open|opened|created|merged)\b|\bmerge[ds]?\b|\bdeploy|\bCI\b|\bNOTES\.md\b/i

const DONE_PREFIX = /^(?:done|definition of done|acceptance(?: criteria)?|success|done when)\s*[:\-–—]\s*/i
const CHANGE_PREFIX = /^(?:change|fix|goal|deliverable|build)\s*[:\-–—]\s*/i
const SECTION_HEAD = /^(?:#+\s*)?(?:done|definition of done|acceptance criteria|acceptance|success criteria|deliverables?)\s*:?\s*$/i
const BULLET = /^(?:[-*•]|\d+[.)])\s+/

function clean(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > MAX_CRITERION_CHARS ? `${t.slice(0, MAX_CRITERION_CHARS - 1)}…` : t
}

function slug(s: string, fallback: string): string {
  const v = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')
  return v || fallback
}

/** Pure: derive a short rubric from the card's own text, or say why it cannot. */
export function deriveRubricFromCard(card: RubricCardText): DerivedRubric {
  const title = clean(card.title ?? '')
  const description = (card.description ?? '').trim()
  const goal = (card.completion_goal ?? '').trim()

  const statements: Array<{ text: string; kind: 'done' | 'change' }> = []
  const push = (text: string, kind: 'done' | 'change') => {
    const t = clean(text)
    if (t.length < 8 || LIFECYCLE_OR_PROCESS.test(t)) return
    if (statements.some((s) => s.text.toLowerCase() === t.toLowerCase())) return
    statements.push({ text: t, kind })
  }

  let inDoneSection = false
  for (const raw of `${description}\n${goal}`.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) { inDoneSection = false; continue }
    if (SECTION_HEAD.test(line)) { inDoneSection = true; continue }
    if (DONE_PREFIX.test(line)) { push(line.replace(DONE_PREFIX, ''), 'done'); continue }
    if (CHANGE_PREFIX.test(line)) { push(line.replace(CHANGE_PREFIX, ''), 'change'); continue }
    if (inDoneSection && BULLET.test(line)) { push(line.replace(BULLET, ''), 'done'); continue }
    if (inDoneSection && !BULLET.test(line)) inDoneSection = false
  }

  // Nothing structured: the description's first plain paragraph is the ask.
  if (statements.length === 0 && description) {
    const firstPara = description.split(/\n\s*\n/)[0] ?? ''
    push(firstPara, 'change')
  }
  if (goal && !statements.some((s) => s.kind === 'done')) {
    push(goal.split(/\n\s*\n/)[0] ?? '', 'done')
  }

  const titleWords = title.split(/\s+/).filter(Boolean).length
  if (statements.length === 0 && titleWords < 3) {
    const why = !title && !description && !goal
      ? 'the card has no title, description or completion goal'
      : 'the card title is too short to grade against and the description/completion goal has no testable statement'
    return {
      criteria: null,
      reason: `No acceptance criteria are locked and none could be derived: ${why}. ` +
        'Add a "Done:" line to the card description (or lock criteria via POST /api/internal/reviews/:id/criteria), then re-request the review.',
    }
  }

  const criteria: AcceptanceCriterion[] = []
  if (title) {
    criteria.push({
      id: 'card-title-delivered',
      criterion: `The change on the card's branch delivers what the card title asks for: "${title}".`,
      type: 'functional',
      method: 'doc',
    })
  }
  const used = new Set(criteria.map((c) => c.id))
  for (const [i, s] of statements.entries()) {
    if (criteria.length >= MAX_DERIVED_CRITERIA - 1) break
    let id = `${s.kind}-${slug(s.text, String(i + 1))}`
    while (used.has(id)) id = `${id}-${i + 1}`
    used.add(id)
    criteria.push({
      id,
      criterion: s.kind === 'done'
        ? `Done as the card states it: ${s.text}`
        : `The change the card asks for is made: ${s.text}`,
      type: 'functional',
      method: 'doc',
    })
  }
  criteria.push({
    id: 'checks-pass',
    criterion: 'The code on the branch typechecks and its own tests (new or updated for this change) pass.',
    type: 'functional',
    method: 'static',
  })
  return { criteria }
}

interface RubricRow {
  id: number
  title: string | null
  description: string | null
  completion_goal: string | null
  acceptance_criteria: string | null
  acceptance_criteria_relocks: number | null
}

/**
 * Return the locked rubric for a card; when none is locked, derive one from the card text
 * and LOCK it (only if still unlocked — a concurrent reviewer POST wins), or return the
 * reason it cannot be derived. Returns null when the objective does not exist.
 *
 * obj 901972: a stored PLACEHOLDER rubric is never handed out as the bar. While the card's one
 * re-lock is unused it is replaced by the rubric derived from the card (`source: 'relocked'`);
 * otherwise the answer is `criteria: null` with the reason, so the reviewer blocks instead of
 * passing against "simple test".
 */
export function ensureReviewRubric(db: Database.Database, objectiveId: number | string): EnsuredRubric | null {
  const row = db
    .prepare('SELECT id, title, description, completion_goal, acceptance_criteria, acceptance_criteria_relocks FROM objectives WHERE id = ?')
    .get(objectiveId) as RubricRow | undefined
  if (!row) return null

  const locked = parseLockedCriteria(row.acceptance_criteria)
  if (locked.length > 0) {
    const quality = rubricQuality(locked, row)
    if (quality.ok) return { criteria: locked, source: 'locked' }
    return replacePlaceholderLock(db, row, locked, describeRubricProblems(quality.problems))
  }

  const derived = deriveRubricFromCard(row)
  if (!derived.criteria) {
    console.warn(`[review-rubric] obj ${row.id}: no rubric locked and none derivable — ${derived.reason}`)
    return { criteria: null, source: 'none', reason: derived.reason }
  }

  const res = db
    .prepare(
      `UPDATE objectives SET acceptance_criteria = ?, updated_at = datetime('now')
        WHERE id = ? AND (acceptance_criteria IS NULL OR TRIM(acceptance_criteria) IN ('', '[]', 'null'))`,
    )
    .run(JSON.stringify(derived.criteria), row.id)
  if (res.changes === 0) {
    // Someone locked a rubric between our read and write — theirs is the lock.
    const again = db.prepare('SELECT acceptance_criteria FROM objectives WHERE id = ?').get(row.id) as
      | { acceptance_criteria: string | null } | undefined
    const theirs = parseLockedCriteria(again?.acceptance_criteria)
    if (theirs.length > 0) return { criteria: theirs, source: 'locked' }
  }
  console.log(`[review-rubric] obj ${row.id}: no rubric was locked — locked ${derived.criteria.length} criteria derived from the card text`)
  return { criteria: derived.criteria, source: 'derived' }
}

function replacePlaceholderLock(
  db: Database.Database,
  row: RubricRow,
  locked: AcceptanceCriterion[],
  problems: string,
): EnsuredRubric {
  const fix = 'POST real criteria taken from the card to /api/internal/reviews/:id/criteria, then re-request the review.'
  if ((row.acceptance_criteria_relocks ?? 0) >= MAX_RUBRIC_RELOCKS) {
    const reason = `The locked rubric is a placeholder (${problems}) and this card's one re-lock is already used. ` +
      'A person must replace the rubric before the card can be graded.'
    console.warn(`[review-rubric] obj ${row.id}: ${reason}`)
    return { criteria: null, source: 'none', reason }
  }
  const derived = deriveRubricFromCard(row)
  if (!derived.criteria || !rubricQuality(derived.criteria, row).ok) {
    const reason = `The locked rubric is a placeholder (${problems}) and no real rubric could be derived from the card. ${fix}`
    console.warn(`[review-rubric] obj ${row.id}: ${reason}`)
    return { criteria: null, source: 'none', reason }
  }
  const res = db
    .prepare(
      `UPDATE objectives SET acceptance_criteria = ?, acceptance_criteria_relocks = COALESCE(acceptance_criteria_relocks, 0) + 1,
              updated_at = datetime('now')
        WHERE id = ? AND COALESCE(acceptance_criteria_relocks, 0) < ? AND acceptance_criteria IS ?`,
    )
    .run(JSON.stringify(derived.criteria), row.id, MAX_RUBRIC_RELOCKS, row.acceptance_criteria)
  if (res.changes === 0) {
    // A reviewer re-locked between our read and write — read again and judge what is there now.
    return ensureReviewRubric(db, row.id) ?? { criteria: null, source: 'none', reason: 'objective not found' }
  }
  recordRubricRelock(db, row.id, {
    previous: locked,
    next: derived.criteria,
    reason: `Locked rubric was a placeholder (${problems}); replaced with the rubric derived from the card.`,
    by: 'server',
  })
  console.log(`[review-rubric] obj ${row.id}: placeholder rubric replaced with ${derived.criteria.length} criteria derived from the card (re-lock used)`)
  return { criteria: derived.criteria, source: 'relocked' }
}
