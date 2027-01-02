/**
 * Pure poller decision functions — extracted from state-poller.ts (behavior frozen).
 * No DB, no tmux, no timers. The poll loop in state-poller.ts calls these.
 */
import { isClearDeadSessionEnabled } from './objective-audit.js'
import { classifyMergeLane, type MergeLane } from './merge-lane.js'
import type { StartupFailure } from './session-startup-failure.js'
import { isProductionIssueCard } from '../lib/production-issue.js'
import type {
  Objective,
  ObjectiveStatus,
  ObjectiveType,
  AcceptanceCriterion,
  AcceptanceCriterionResult,
} from '@operationkit/shared'

export const MAX_NOOP_RESPAWNS = 2

export interface NoOpDecision {
  /** true when the session produced 0 tool calls AND 0 file changes. */
  isNoOp: boolean
  /** 'none' = real session (route normally); 'respawn' = no-op under the cap,
   *  re-spawn the worker; 'block' = no-op with the re-spawn budget exhausted;
   *  'skip-reviewer' = ran (has tool calls) but produced no files and died in
   *  under SHORT_SESSION_SKIP_REVIEWER_MS — send to human review, do not spend
   *  a second Claude process grading an empty tree;
   *  'startup-failed' = the spawn wrapper died before the agent ever ran
   *  (obj 900038) — an environment fault, so block with the real reason and do
   *  NOT burn re-spawns on an identical broken spawn. */
  action: 'none' | 'respawn' | 'block' | 'skip-reviewer' | 'startup-failed'
  /** 1-based attempt number to record when action === 'respawn'. */
  attempt?: number
  /** Operator-facing cause, set when action === 'startup-failed'. */
  startupFailure?: StartupFailure
}

/** Sub-35s sessions with zero file changes (the 706967/707614 shape). */
export const SHORT_SESSION_SKIP_REVIEWER_MS = 35_000

/**
 * Pure no-op-spawn classifier (objective 840). Extracted from pollActiveSessions
 * so the branch is unit-testable without a live DB/tmux. Given the deterministic
 * session-intel counts (NOT the async-summary fields) and how many times we have
 * already re-spawned this objective, decide what to do:
 *   - not a no-op            → 'none'  (genuine deliverable; route normally)
 *   - no-op, under the cap   → 'respawn'
 *   - no-op, cap exhausted   → 'block'
 * A no-op is the exact signal the intel pipeline already uses to skip the LLM
 * summary: 0 tool calls AND 0 files created AND 0 files modified.
 */
/**
 * FIX A (obj 700415) — the pure branch the poller's dead-session handler consults
 * to kill the MODE-1 re-park churn. Unit-testable without a live DB/tmux.
 *   - 'skip-noop'       → already review + session_id already null: emit NOTHING
 *                         (no updated_at bump, no broadcast).
 *   - 'clear-session'   → already review + a stale dead session_id: re-park in
 *                         place AND clear session_id so the row leaves the poll
 *                         select set (`session_id IS NOT NULL`) after one pass.
 *   - 'route-to-review' → working→review transition (or flag OFF): unchanged
 *                         legacy behavior (session_id retained).
 * Gated by CC_POLL_CLEAR_DEAD_SESSION (default ON).
 */
export type DeadReparkAction = 'skip-noop' | 'clear-session' | 'route-to-review'
export function decideDeadSessionRepark(
  obj: Pick<Objective, 'status' | 'session_id'>,
  clearEnabled: boolean = isClearDeadSessionEnabled(),
): DeadReparkAction {
  if (clearEnabled && obj.status === 'review') {
    return obj.session_id == null ? 'skip-noop' : 'clear-session'
  }
  return 'route-to-review'
}

export function classifyNoOpSpawn(
  intel: {
    toolCalls: number; filesCreated: number; filesModified: number
    durationMs?: number; completedWithAnswer?: boolean
    /** obj 900038: set when the wrapper died before the agent ever started. */
    startupFailure?: StartupFailure | null
    /**
     * obj 902410 — real evidence (the worktree's own git state is dirty or has
     * commits ahead of origin/main, or the card already carries a linked PR)
     * that the session left something behind even though it made no Write/Edit
     * tool call: a Bash-tool shell write (`cat >`, `tee`, a script) or a bare
     * `git commit` both bypass the Write/Edit-only file count in
     * session-intel-parse.ts. When true, the short-session rule below must NOT
     * fire — this was NOT an empty-tree run.
     */
    hasRealChanges?: boolean
  },
  priorAttempts: number,
  maxRespawns: number = MAX_NOOP_RESPAWNS
): NoOpDecision {
  // obj 900038 — a startup failure OUTRANKS the no-op rules. The session did
  // not "produce nothing"; it never ran, because its environment was broken
  // (an un-enterable /workspace, a missing binary). Re-spawning reproduces the
  // fault exactly, which is how one bad mount turned into six dead cards on the
  // OVH install. Block immediately, carrying the exit code + stderr tail so the
  // card says WHY instead of "ended".
  if (intel.startupFailure) {
    return { isNoOp: true, action: 'startup-failed', startupFailure: intel.startupFailure }
  }
  // A session whose terminal turn is a clean, non-empty success ANSWERED — a
  // pure-answer card legitimately needs 0 tool calls. That is "completed with no
  // tools", not "spawn never produced output": never re-spawn or block it. It
  // falls through to the short-session rule below like any other empty-tree run.
  const isNoOp = intel.toolCalls === 0 && intel.filesCreated === 0 && intel.filesModified === 0 && !intel.completedWithAnswer
  if (isNoOp) {
    if (priorAttempts < maxRespawns) return { isNoOp: true, action: 'respawn', attempt: priorAttempts + 1 }
    return { isNoOp: true, action: 'block' }
  }
  // Ran, but produced no files (by the Write/Edit count) and died almost
  // immediately — the backstop metronome shape (reads, zero writes, <35s).
  // Do not spawn a reviewer — UNLESS real evidence says the tree or branch
  // actually changed (a shell write or a git commit the tool-call count can't
  // see): that is not the empty-tree shape this rule exists for.
  const durationMs = intel.durationMs
  if (
    intel.filesCreated === 0 &&
    intel.filesModified === 0 &&
    typeof durationMs === 'number' &&
    durationMs > 0 &&
    durationMs < SHORT_SESSION_SKIP_REVIEWER_MS
  ) {
    if (intel.hasRealChanges) return { isNoOp: false, action: 'none' }
    return { isNoOp: false, action: 'skip-reviewer' }
  }
  return { isNoOp: false, action: 'none' }
}

/**
 * Type-aware routing for a worker session that just ended cleanly
 * (working→review). Pure + exported so the decision is unit-testable without a
 * live DB/tmux (à la {@link classifyNoOpSpawn}).
 *
 * The pre-fix logic keyed ONLY on `type` (project/bug → ai_review, task →
 * review) and ignored `create_pr` entirely. That stranded every top-level
 * `create_pr` *task*: it opens a real PR but routed straight to the human
 * `review` gate, so the adversarial reviewer never spawned and the
 * `harness/test-agent` commit status (posted only from the reviewer path —
 * {@link postHarnessStatus}) was never set. Branch protection REQUIRES that
 * status, so the PR sat at "no checks reported" forever and the harness loop
 * could never go green end-to-end without hand-driving it (obj 1234; the obj
 * 841/1159 dogfood failures).
 *
 * Fix: a `create_pr` objective routes through ai_review regardless of type
 * UNLESS the merge lane is `green`. Green skips the tmux reviewer: the poller
 * posts `harness/test-agent` itself and CI is the merge gate. Yellow/Red keep
 * the reviewer (UI PRs, unknown files, money/auth, projects, delegators).
 * `skip_ai_review` is still the operator opt-out. When `lane` is omitted the
 * table is byte-identical to the pre-lane logic (create_pr → ai_review).
 */
export function resolveWorkerEndStatus(input: {
  type: ObjectiveType
  delegateMode: boolean
  createPr: boolean
  skipAi: boolean
  hasDelegatorParent: boolean
  isRoutine?: boolean
  /** Risk lane. `green` skips the tmux reviewer (CI is the gate). */
  lane?: MergeLane
  /**
   * obj 900322 (C3) — the session delivered nothing: zero tool calls, zero file
   * changes, and either silence or a refusal. The routine carve-outs below exist
   * so a recurring job does not strand in `review` and fill its
   * `max_queue_depth`; they were never meant to auto-complete a job that did not
   * run. Without this flag an answer-only refusal on a routine card reaches
   * `done` — `completedWithAnswer` exempts it from the no-op check, `isRoutine →
   * 'done'` fires here, and `mustRouteToHumanReview` exempts routine cards too,
   * so nothing in the chain ever disagrees with "finished".
   */
  producedNothing?: boolean
  /**
   * obj 901381 — the card ended with a linked PR (`pr_number` / `pr_url`),
   * whether or not it was created with `create_pr`. A PR is a PR: it gets the
   * same adversarial review a `create_pr` card gets. Omitted = false = the
   * pre-901381 table. Routine cards are excluded by the caller
   * ({@link decideWorkerEndRoute}) so a recurring job never strands in review.
   */
  hasLinkedPr?: boolean
}): ObjectiveStatus {
  const { type, delegateMode, createPr, skipAi, hasDelegatorParent, isRoutine, lane, producedNothing, hasLinkedPr } = input
  if (producedNothing) {
    // Never `done`. A job that produced nothing is visible to a human, with the
    // reason written onto the card by applyTruthfulOutcome.
    return 'review'
  }
  if (delegateMode) {
    // A delegator that reaches here has all workers done. Its deliverable is the
    // orchestration + synthesis, which goes straight to the human gate —
    // adversarial AI review of a coordinator adds no value.
    return 'review'
  }
  if (lane === 'green') {
    // Low-risk: skip the tmux reviewer. Do NOT auto-complete — only a human or
    // the authenticated Agent API may write `done` on a top-level card
    // (obj 708538: outreach kept bouncing to done on every session end).
    // Routines still auto-done so they don't fill max_queue_depth.
    if (isRoutine && type === 'task') return 'done'
    return 'review'
  }
  if ((createPr || hasLinkedPr) && !skipAi) {
    // Yellow/Red (and omitted lane): reviewer posts harness/test-agent.
    // Green already returned above — poller posts harness on that path.
    return 'ai_review'
  }
  if (type === 'task' && !skipAi && hasDelegatorParent) {
    // Delegator worker → independent adversarial review BEFORE the delegator
    // accepts it. Graded against the delegator-supplied acceptance_criteria.
    return 'ai_review'
  }
  if (type === 'task') {
    // Routine-spawned tasks (recurring "jobs") auto-complete to `done` — they
    // must NOT strand in `review`, because every routine has max_queue_depth and
    // a stranded review card permanently fills its slot, silently killing the
    // schedule (obj 1970: all 7 routines stopped firing ~Jun 21 this way). This
    // mirrors mustRouteToHumanReview's routine carve-out (lib/human-tracked.ts),
    // which the Jun 21 human-review-gate refactor applied to the done-PATCH guard
    // but missed here in the poller's routing. job_disposition still lanes flagged
    // jobs on the Jobs board after auto-done, so nothing is lost.
    if (isRoutine) return 'done'
    return 'review' // human-tracked tasks land in `review` for the human to mark done
  }
  if (skipAi) {
    // Opt-out: project lands in review, bug lands in done.
    return type === 'project' ? 'review' : 'done'
  }
  return 'ai_review' // projects and bugs
}

/** obj 901381 — does this card carry a linked PR (number or URL)? */
export function hasLinkedPr(o: { pr_number?: number | null; pr_url?: string | null }): boolean {
  return o.pr_number != null || (typeof o.pr_url === 'string' && o.pr_url.trim() !== '')
}

/**
 * obj 901381 — the ONE routing decision for a worker that just ended cleanly
 * (working→review), taken from the objective ROW. `poller-loop.ts` calls this;
 * it used to inline the same two calls with `createPr: !!objective.create_pr`
 * as the only PR signal, which is what stranded chat-filed cards: a card filed
 * with `create_pr = 0` whose session opened a PR was classified `green`
 * (merge-lane.ts, no createPr → green) and `resolveWorkerEndStatus` sent green
 * to `review` — no reviewer, no verdict, ever.
 *
 * Now a linked PR (`pr_number` / `pr_url`, set by `/pr-created` or the
 * session-end autolink) counts as a PR whatever the card's origin. Routine
 * cards keep the old routing so a recurring job cannot fill its
 * `max_queue_depth` with review cards (obj 1970).
 */
export function decideWorkerEndRoute(
  objective: Pick<Objective, 'type' | 'create_pr' | 'delegate_mode' | 'pr_number' | 'pr_url' | 'routine_id'> & {
    skip_ai_review?: boolean | number | null
    origin?: string | null
  },
  ctx: {
    redPath: boolean
    filesKnown: boolean
    uiTouched: boolean
    hasDelegatorParent: boolean
    producedNothing?: boolean
    /**
     * obj 901770 — this routine card's PR must ALWAYS get the independent AI
     * review (a code-health run). Without it a routine `task` with a
     * backend-only PR is `green` and auto-completes to `done` with no reviewer.
     * Applies only when the card really carries a linked PR; a run that opened
     * no PR ("nothing to do") routes exactly as before.
     */
    alwaysReviewPr?: boolean
  },
): { lane: MergeLane; status: ObjectiveStatus; prLinked: boolean } {
  const isRoutine = objective.routine_id != null
  if (ctx.alwaysReviewPr && hasLinkedPr(objective) && !ctx.producedNothing && !objective.delegate_mode) {
    return { lane: 'yellow', status: objective.skip_ai_review ? 'review' : 'ai_review', prLinked: true }
  }
  const prLinked = hasLinkedPr(objective) && !isRoutine
  const createPr = !!objective.create_pr
  // obj 901771 — a fix for a production signal always gets the independent AI
  // review: it is red-lane (never green, which skips the reviewer) and a
  // skip_ai_review flag on it is ignored.
  const productionIssue = isProductionIssueCard(objective)
  const lane = classifyMergeLane({
    type: objective.type,
    createPr,
    delegateMode: !!objective.delegate_mode,
    redPath: ctx.redPath || productionIssue,
    filesKnown: ctx.filesKnown,
    uiTouched: ctx.uiTouched,
    prLinked,
  })
  const status = resolveWorkerEndStatus({
    type: objective.type,
    delegateMode: !!objective.delegate_mode,
    createPr,
    skipAi: !!objective.skip_ai_review && !productionIssue,
    hasDelegatorParent: ctx.hasDelegatorParent,
    isRoutine,
    lane,
    producedNothing: ctx.producedNothing,
    hasLinkedPr: prLinked,
  })
  return { lane, status, prLinked }
}

export type DelegatorBackstopAction = 'nudge' | 'route-review' | 'none'

/**
 * Pure decision: should a wedged delegator be recovered, and how?
 * - live working session → 'none' (a live delegator is fine, never disturb it).
 * - age below threshold → 'none' (don't race a just-parked/just-spawned delegator).
 * - otherwise, if there is actionable work (any child in queue/review, or all
 *   children done) → 'nudge' (revive it to spawn/synthesize; bypasses the spent-sig gate).
 * - otherwise (no children, or children exist but none actionable and not all-done)
 *   with no live session → 'route-review' (make it visible + resumable to a human).
 */
export function delegatorBackstopDecision(input: {
  hasLiveSession: boolean
  ageMs: number
  kids: { id: number; status: string }[]
  thresholdMs: number
}): { recover: boolean; action: DelegatorBackstopAction; why: string } {
  const { hasLiveSession, ageMs, kids, thresholdMs } = input
  if (hasLiveSession) return { recover: false, action: 'none', why: 'live working session' }
  if (ageMs < thresholdMs) {
    return { recover: false, action: 'none', why: `wedged ${Math.round(ageMs / 60000)}min < threshold ${Math.round(thresholdMs / 60000)}min` }
  }
  const actionable = kids.filter(k => k.status === 'queue' || k.status === 'review').length
  const allDone = kids.length > 0 && kids.every(k => k.status === 'done')
  if (actionable > 0 || allDone) {
    const why = allDone
      ? 'all workers done — synthesize (nudge past spent signature)'
      : `${actionable} worker(s) queue/review (nudge past spent signature)`
    return { recover: true, action: 'nudge', why }
  }
  // No live session and nothing actionable to nudge for: either zero children,
  // or children that are all in a non-actionable, non-terminal mix. Force-route
  // to review exactly like the orphan sweep so a human can pick it up.
  const why = kids.length === 0
    ? 'no children and no live session — force-route to review'
    : 'no actionable children and no live session — force-route to review'
  return { recover: true, action: 'route-review', why }
}

/** Return the body of the LAST complete `<tag>…</tag>` block in `text`, trimmed.
 *
 * The reviewer transcript is every assistant message joined together, so a tag
 * the reviewer wrote while still working (e.g. "if the preview stays down I will
 * emit `<verdict>blocked</verdict>`") can appear before its final answer. The
 * final block is the reviewer's answer, so it wins. The body may not contain
 * another opening `<tag>`, so an early unclosed tag is not glued onto the final
 * block. Exported for unit testing. */
export function extractTag(text: string, tag: string): string | null {
  const re = new RegExp(`<${tag}>((?:(?!<${tag}>)[\\s\\S])*?)<\\/${tag}>`, 'gi')
  let last: string | null = null
  for (const m of text.matchAll(re)) last = m[1]
  return last === null ? null : last.trim()
}

/** Parse the `<feature_brief>` block (obj 937): the reviewer emits a JSON object
 * describing the shipped feature in plain stakeholder English. Returns the raw
 * JSON string if it parses to an object, else '' (empty → no brief stored).
 * Exported for unit testing. */
export function extractFeatureBriefTag(text: string): string {
  const raw = extractTag(text, 'feature_brief')
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return JSON.stringify(parsed)
  } catch { /* fall through to default */ }
  return ''
}

/** Parse the `<screenshots>` block (obj 937): a NEWLINE-separated list of absolute
 * screenshot paths the reviewer reused from its Playwright captures. Splits on
 * newlines, trims, drops empties. Exported for unit testing. */
export function extractScreenshotsTag(text: string): string[] {
  const raw = extractTag(text, 'screenshots')
  if (!raw) return []
  return raw
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean)
}

/** Parse a `<tag>` whose body is a JSON array; default to '[]' on any failure.
 * Exported for unit testing of the PR-gated test-agent structured-output parser. */
export function extractJsonArrayTag(text: string, tag: string): string {
  const raw = extractTag(text, tag)
  if (!raw) return '[]'
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) return JSON.stringify(parsed)
  } catch { /* fall through to default */ }
  return '[]'
}

/** Tolerant matcher for a single findings line. Allows a leading bullet, mixed
 *  case, and BLOCKED/SKIP/SKIPPED (all three are saved as `skipped`). Captures
 *  status, criterion id, and trailing evidence. Each stretch of whitespace
 *  belongs to exactly one part of the pattern, so a line with thousands of
 *  spaces is rejected quickly instead of stalling the poll loop. */
const CRITERION_LINE_RE = /^\s*(?:[-*]\s*)?\[\s*(PASS|FAIL|BLOCKED|SKIP|SKIPPED)\s*\]\s*([^:\]\s](?:[^:\]]*[^:\]\s])?)\s*:\s*((?:\S.*)?)$/i

/** Match filesystem paths / filenames ending in a screenshot image extension. */
const SCREENSHOT_PATH_RE = /(?:~?\/|\.\/)?[\w./-]+\.(?:png|jpe?g|gif|webp)/gi

export function extractScreenshotPaths(text: string | null | undefined): string[] {
  if (!text) return []
  const out = new Set<string>()
  for (const m of text.matchAll(SCREENSHOT_PATH_RE)) out.add(m[0])
  return [...out]
}

// ── Review evidence: what the reviewer did, not what it says it did ──────────

export type ReviewMode = 'browser' | 'api' | 'doc' | 'noop'

/** A Playwright browser tool under any MCP server name: `browser_navigate`,
 *  `mcp__playwright__browser_click`, `card-browser.browser_take_screenshot`. */
const BROWSER_TOOL_RE = /(?:^|[^a-z0-9])browser_[a-z_]+$/i

export function isBrowserToolName(name: string | null | undefined): boolean {
  return typeof name === 'string' && BROWSER_TOOL_RE.test(name)
}

/**
 * The verification mode a review row records. The reviewer's `<mode>` tag is a
 * claim, and the review panel shows the mode to the person signing off, so
 * `browser` is recorded only when the session called a browser tool. A missing
 * or unknown tag is recorded as `doc` (the reviewer read code and docs). A
 * `browser` tag with no browser call behind it is recorded as `doc` too, and
 * `unbackedBrowserClaim` says so, so the findings can explain the change.
 * `api`, `doc` and `noop` claim no browser, so they are kept as written.
 */
export function resolveReviewMode(
  tag: string | null | undefined,
  toolNames: readonly (string | undefined)[],
): { mode: ReviewMode; unbackedBrowserClaim: boolean } {
  const claimed = (tag ?? '').trim().toLowerCase()
  if (claimed === 'api' || claimed === 'doc' || claimed === 'noop') {
    return { mode: claimed, unbackedBrowserClaim: false }
  }
  if (toolNames.some(isBrowserToolName)) return { mode: 'browser', unbackedBrowserClaim: false }
  return { mode: 'doc', unbackedBrowserClaim: claimed === 'browser' }
}

/**
 * Splits the screenshot and artifact paths a review cites into ones a person
 * can open and ones that are not there. An http(s) URL (an uploaded capture) is
 * kept as is. A local path is kept only when `isReadableFile` says it is a
 * screenshot the server may read (the reviewer's own screenshot folder). The paths are scraped from the reviewer's own text, so a
 * `.png` it only mentioned (an asset in the diff, a capture it meant to take)
 * would otherwise be listed as evidence. Order is kept and duplicates dropped.
 */
export function splitEvidencePaths(
  paths: readonly unknown[],
  isReadableFile: (p: string) => boolean,
): { kept: string[]; missing: string[] } {
  const kept: string[] = []
  const missing: string[] = []
  for (const p of new Set(paths)) {
    if (typeof p !== 'string' || p.trim() === '') continue
    if (/^https?:\/\//i.test(p) || isReadableFile(p)) kept.push(p)
    else missing.push(p)
  }
  return { kept, missing }
}

const MAX_LISTED_MISSING_PATHS = 5

/**
 * Notes appended to the stored findings when the server changed what the
 * reviewer claimed. They go at the END, so findings that must start with a
 * marker line (`PREVIEW-INFRA-UNREACHABLE`) keep it. The text depends only on
 * its inputs, so the no-progress check still sees repeated findings as repeats.
 */
export function reviewEvidenceNotes(opts: { unbackedBrowserClaim: boolean; missingPaths: readonly string[] }): string[] {
  const notes: string[] = []
  if (opts.unbackedBrowserClaim) {
    notes.push('> Recorded as `doc`, not `browser`: the reviewer wrote `<mode>browser</mode>` but made no browser tool calls.')
  }
  const n = opts.missingPaths.length
  if (n > 0) {
    const listed = opts.missingPaths.slice(0, MAX_LISTED_MISSING_PATHS).map(p => `\`${p}\``).join(', ')
    const more = n > MAX_LISTED_MISSING_PATHS ? ` (+${n - MAX_LISTED_MISSING_PATHS} more)` : ''
    notes.push(`> ${n === 1 ? '1 screenshot or artifact path' : `${n} screenshot or artifact paths`} the reviewer cited ${n === 1 ? 'is not a screenshot' : 'are not screenshots'} in the reviewer's own screenshot folder on this server, so ${n === 1 ? 'it is' : 'they are'} not listed as evidence: ${listed}${more}.`)
  }
  return notes
}

/** Coerce the objective's acceptance_criteria (JSON string on the raw row, or an
 *  already-parsed array) into a typed array. Returns [] on anything unparseable. */
export function parseAcceptanceCriteria(raw: unknown): AcceptanceCriterion[] {
  if (!raw) return []
  let val: unknown = raw
  if (typeof raw === 'string') {
    try { val = JSON.parse(raw) } catch { return [] }
  }
  return Array.isArray(val) ? (val as AcceptanceCriterion[]) : []
}

/**
 * Parse the reviewer's <findings> block into per-criterion results aligned to the
 * locked rubric. Each parsed line becomes one result; a per-line screenshot path
 * (if the evidence references an image) is attached. If no lines parse but a
 * rubric exists, we persist one `skipped` entry per criterion so the row carries
 * the real rubric shape rather than a blind empty array.
 */
export function parseCriteriaResults(
  findings: string | null | undefined,
  acceptanceCriteria: AcceptanceCriterion[]
): AcceptanceCriterionResult[] {
  const results: AcceptanceCriterionResult[] = []
  if (findings) {
    for (const line of findings.split('\n')) {
      const m = line.match(CRITERION_LINE_RE)
      if (!m) continue
      const statusRaw = m[1].toUpperCase()
      const status: AcceptanceCriterionResult['status'] =
        statusRaw === 'PASS' ? 'pass' : statusRaw === 'FAIL' ? 'fail' : 'skipped'
      const evidence = m[3].trim()
      const shots = extractScreenshotPaths(evidence)
      results.push({
        criterion_id: m[2].trim(),
        status,
        evidence,
        screenshot_path: shots[0] ?? null,
      })
    }
  }
  if (results.length === 0 && acceptanceCriteria.length > 0) {
    for (const c of acceptanceCriteria) {
      results.push({ criterion_id: c.id, status: 'skipped', evidence: '', screenshot_path: null })
    }
  }
  return results
}

/**
 * Checks a "pass" verdict against the reviewer's own criterion lines. The prompt
 * says pass means every criterion passed, so a pass with a [FAIL] line becomes a
 * fail, and `contradictedBy` names the failed criteria. Any [FAIL] line counts,
 * even one whose id is not in the saved list. A missing or skipped criterion does
 * not, because for backend-only changes the reviewer gets a trimmed list
 * (`rubricForChangedFiles`) that differs from the saved one.
 */
export function reconcilePassVerdict<V extends string | null>(
  verdict: V,
  results: Pick<AcceptanceCriterionResult, 'criterion_id' | 'status'>[],
): { verdict: V | 'fail'; contradictedBy: string[] } {
  if (verdict !== 'pass') return { verdict, contradictedBy: [] }
  const contradictedBy = [...new Set(results.filter(r => r.status === 'fail').map(r => r.criterion_id))]
  return { verdict: contradictedBy.length > 0 ? 'fail' : verdict, contradictedBy }
}

// Bounce cap after a FAIL. Last 7d in prod: 350 first-pass passes vs 9 third-round
// passes (and 12 third-round fails). A third bounce is mostly token burn; escalate.
export const AI_REVIEW_ITERATION_CAP = 2

/**
 * Effort tier → CUMULATIVE per-objective spend ceiling (USD), enforced across
 * ALL respawns of an objective (the per-spawn `--max-budget-usd` resets every
 * respawn, so without a cumulative ceiling a multi-turn objective can burn
 * N × budget unbounded — ST3 / audit W3). Env-overridable; generous defaults.
 */
export const AI_REVIEW_BUDGET_CEILING_USD: Record<string, number> = {
  normal: parseFloat(process.env.OBJECTIVE_CEILING_NORMAL_USD || '75'),
  high: parseFloat(process.env.OBJECTIVE_CEILING_HIGH_USD || '150'),
  ultracode: parseFloat(process.env.OBJECTIVE_CEILING_ULTRACODE_USD || '300'),
}

export function budgetCeilingForEffort(effort: string | null | undefined): number {
  return AI_REVIEW_BUDGET_CEILING_USD[effort || 'normal'] ?? AI_REVIEW_BUDGET_CEILING_USD.normal
}

export type CapOutReason = 'iteration-cap' | 'budget' | 'no-progress'

export type FailType = 'completeness' | 'logic'

/**
 * Pattern bank for `classifyFailType` — every pattern below is verified against
 * the iteration-1 `markdown_body` of a real cap-out in prod (objectives 713954,
 * 713962, 713979, 714006, 714114 — 2026-10-05 distillation window, ~$80 burned
 * on a guaranteed-to-fail iter-2). Each is a signal that the FAIL is about
 * missing/uncommitted/in-flight EVIDENCE of work that may already be done, not
 * a defect in the diff itself — so bouncing a follow-up into the SAME (often
 * already-exited) worker session re-confirms the identical FAIL on iteration 2
 * before the iteration cap ever gets a chance to help.
 */
const COMPLETENESS_PATTERNS: RegExp[] = [
  /\bzero commits?\b/i,
  /\bno commits? (?:exist|found|on)\b/i,
  /\buncommitted\b/i,
  /\bexists? untracked\b/i,
  /\b(?:is|are|left) untracked\b/i,
  /\bunpushed\b/i,
  /\blocal-only\b/i,
  /\bno ARTIFACT\.md\b/i,
  /\bARTIFACT\.md was (?:never|not) written\b/i,
  /\bTBD\b/,
  /\bpending (?:apply|completion|the apply)\b/i,
  /\bmid-apply\b/i,
  /\bstill (?:in flight|running|in progress)\b/i,
  /\bnot (?:yet )?merged\b/i,
  /\bstill open\b/i,
  /\bIN_PROGRESS\b/,
]

/**
 * Classify a FAIL verdict's findings text as `completeness` (missing/uncommitted/
 * in-flight evidence — unrecoverable by re-prompting the SAME worker session,
 * since the work/process that would produce the evidence already ended) or
 * `logic` (an actual code/behavior defect the worker can fix by editing and
 * re-running). Pure string classifier — no DB, no network — so it is
 * unit-testable and safe to call from the hot review-decision path.
 */
export function classifyFailType(findings: string | null | undefined): FailType {
  const text = findings || ''
  return COMPLETENESS_PATTERNS.some((re) => re.test(text)) ? 'completeness' : 'logic'
}

/**
 * Pure decision for whether a failed AI review should bounce back to the worker
 * for another iteration, respawn a FRESH worker session, or stop and escalate
 * (cap-out). Order of checks:
 *   (a) iteration cap reached (backstop) → cap,
 *   (b) CUMULATIVE objective spend ≥ the effort-derived ceiling (the gap ST3
 *       closes — `--max-budget-usd` resets per spawn, this does not) → cap,
 *   (c) iteration 1 FAIL classified `completeness` → respawn (skip the
 *       guaranteed-to-fail bounce-into-the-same-session iter-2 — see
 *       `classifyFailType`),
 *   (d) the reviewer's findings repeat verbatim, or no previously-failing
 *       criterion flipped to pass (no-progress — another bounce just burns
 *       budget) → cap.
 * Extracted as a pure function so the cap-out logic is unit-testable. (ST3)
 */
export function decideRespawnAction(input: {
  iteration: number
  iterationCap: number
  spend: number
  ceiling: number
  findings: string | null
  prevFindings: string | null
  failedCriteriaIds?: string[]      // current round's status==='fail' criterion ids
  prevFailedCriteriaIds?: string[]  // previous round's status==='fail' criterion ids
}): { action: 'bounce' } | { action: 'respawn'; reason: 'completeness' } | { action: 'cap'; reason: CapOutReason } {
  const {
    iteration, iterationCap, spend, ceiling, findings, prevFindings,
    failedCriteriaIds, prevFailedCriteriaIds,
  } = input
  if (iteration >= iterationCap) return { action: 'cap', reason: 'iteration-cap' }
  if (ceiling > 0 && spend >= ceiling) return { action: 'cap', reason: 'budget' }
  // Completeness-type iter-1 FAIL: the worker's session already ended (or is
  // mid-apply/unmerged — state outside its control to fix by just talking more
  // in the SAME session). Respawn a fresh worker with the findings as context
  // instead of bouncing a follow-up into a session that cannot act on it — this
  // is what makes iteration 2's review meaningful instead of a guaranteed repeat.
  // Only fires on the FIRST fail; a second completeness-type fail after a
  // respawn still falls through to the normal cap-out logic below/above.
  if (iteration === 1 && classifyFailType(findings) === 'completeness') {
    return { action: 'respawn', reason: 'completeness' }
  }
  // No-progress by CRITERIA (preferred). When a structured failing-criterion set is
  // available for BOTH rounds and NO criterion that failed last round flipped to pass
  // this round, the worker resolved nothing the reviewer flagged — another bounce just
  // re-confirms the same verdict. (Every prior-failing id still failing ⇒ set unchanged
  // or grown ⇒ no fail→pass flip.) This is the live no-progress key; the verbatim-
  // markdown check below almost never fires because the reviewer rephrases evidence
  // every round, so non-converging reviews otherwise bounce to the iteration cap.
  if (
    failedCriteriaIds && failedCriteriaIds.length > 0 &&
    prevFailedCriteriaIds && prevFailedCriteriaIds.length > 0
  ) {
    const current = new Set(failedCriteriaIds)
    const noneFlippedToPass = prevFailedCriteriaIds.every((id) => current.has(id))
    if (noneFlippedToPass) return { action: 'cap', reason: 'no-progress' }
  }
  // Fallback: verbatim findings match (legacy guard; kept as a backstop for reviews
  // that emit no parseable criteria_results on either side).
  const a = (findings || '').trim()
  const b = (prevFindings || '').trim()
  if (a.length > 0 && a === b) return { action: 'cap', reason: 'no-progress' }
  return { action: 'bounce' }
}

/**
 * Extract the set of FAILING criterion ids from a stored/derived criteria_results
 * JSON string. Robust to both shapes the column can hold: the PR-harness
 * `<criteria_results>` emit (`id`) and the QW4 rubric-aligned parse (`criterion_id`).
 * Returns [] on null/parse-error/non-array — so a missing or malformed row degrades
 * to "no set available" (the verbatim fallback then governs), never a false cap.
 */
export function failingCriterionIds(criteriaResultsJson: string | null | undefined): string[] {
  if (!criteriaResultsJson) return []
  try {
    const parsed = JSON.parse(criteriaResultsJson) as Array<{
      id?: string; criterion_id?: string; status?: string
    }>
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((c) => c && c.status === 'fail')
      .map((c) => c.criterion_id ?? c.id ?? '')
      .filter((id) => id.length > 0)
  } catch {
    return []
  }
}

export type WatchdogReason = 'idle' | 'wall-clock'

/**
 * Pure decision: should a worker be force-routed off `working`? Force-routes
 * when JSONL has been idle beyond `idleForceMs`, OR wall-clock since spawn has
 * exceeded `wallClockLimitMs`. A limit <= 0 disables that arm. Pure so it is
 * unit-testable without the filesystem.
 */
export function watchdogDecision(input: {
  idleMs: number
  wallClockMs: number
  idleForceMs: number
  wallClockLimitMs: number
}): { forceRoute: boolean; reason: WatchdogReason | null } {
  const { idleMs, wallClockMs, idleForceMs, wallClockLimitMs } = input
  if (wallClockLimitMs > 0 && wallClockMs >= wallClockLimitMs) return { forceRoute: true, reason: 'wall-clock' }
  if (idleForceMs > 0 && idleMs >= idleForceMs) return { forceRoute: true, reason: 'idle' }
  return { forceRoute: false, reason: null }
}

/**
 * Pure selector for the per-tick review `session_id` clear (obj 712954). A
 * `review` card normally drops its session_id so it leaves the live poll set
 * (and its tmux becomes reapable). A card whose live session is parked between
 * turns with pending background work (ScheduleWakeup / async Agent / Monitor
 * inside the horizon) keeps it — clearing it is what hands the still-running
 * worker to the orphan sweep. Fail-safe: a predicate error clears as before.
 */
export function selectReviewSessionIdsToClear(
  rows: Array<{ id: number; session_id: string | null }>,
  hasPendingWork: (sessionId: string) => boolean,
): number[] {
  const ids: number[] = []
  for (const r of rows) {
    if (!r.session_id) continue
    let keep = false
    try { keep = hasPendingWork(r.session_id) } catch { keep = false }
    if (!keep) ids.push(r.id)
  }
  return ids
}

/**
 * obj 900372 — plan the per-tick review `session_id` sweep so a session's END is
 * always accounted. The poller skips `review` cards, so a card moved to review by
 * anything other than the poller's own working→review transition (the worker or a
 * bot PATCHing status, a CI gate, a stop) never reached handleSessionDeath: the
 * sweep nulled session_id and the run vanished — session_count 0, $0, 0 tokens,
 * empty timeline (#900371). Now:
 *  - live + pending background work → keep (unchanged, obj 712954);
 *  - live, card moved to review < graceMs ago → keep for now: the worker is still
 *    finishing its turn; it is accounted on a later tick, once it has exited;
 *  - otherwise clear, and if the process is gone, account its death first.
 * Fail-safe: predicate errors fall through to "clear without accounting", the
 * previous behavior.
 */
export function planReviewSessionSweep(
  rows: Array<{ id: number; session_id: string | null; updated_at?: string | null }>,
  probe: {
    hasPendingWork: (sessionId: string) => boolean
    isAlive: (sessionId: string) => boolean
    nowMs: number
    graceMs: number
  },
): { clear: number[]; account: string[] } {
  const clear: number[] = []
  const account: string[] = []
  for (const r of rows) {
    if (!r.session_id) continue
    let alive = true
    try { alive = probe.isAlive(r.session_id) } catch { alive = true }
    let pending = false
    try { pending = alive && probe.hasPendingWork(r.session_id) } catch { pending = false }
    if (pending) continue
    if (alive) {
      const raw = r.updated_at ?? ''
      const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw.replace(' ', 'T') : `${raw.replace(' ', 'T')}Z`
      const movedAt = Date.parse(iso)
      if (Number.isFinite(movedAt) && probe.nowMs - movedAt < probe.graceMs) continue
    } else {
      account.push(r.session_id)
    }
    clear.push(r.id)
  }
  return { clear, account }
}
