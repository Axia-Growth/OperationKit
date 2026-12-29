/**
 * Verification strip data for ONE card (L-27 B2, obj 902848).
 *
 * `buildCardVerification` answers "can I sign this off?" in one read: the card's
 * pull requests with their stored state, the check rollup GitHub reports NOW,
 * the AI review verdict with its findings, and the first part of ARTIFACT.md.
 * It is read-only: it never changes a card, a PR row or a review.
 *
 * Where each part comes from (all of it already existed):
 *   - PR list + state   `objective_prs` (webhook + `pr-state-refresh`), plus the
 *                       card's own `pr_url` when no row carries it
 *   - checks            `readPrFacts` (`gh pr view … statusCheckRollup`), the same
 *                       read the status-claim guard uses, through `cardGithubExec`
 *                       (the server's login, else the card owner's connection).
 *                       No new permission, scope or secret.
 *   - AI review         `objectives.ai_review_*` + `reviewStageOf`
 *   - ARTIFACT.md       `readArtifact` (the artifacts route's reader: redacted,
 *                       symlink-safe, scratch file never served)
 *
 * GitHub is not called on every render. One read per PR is kept in memory:
 * 60 s for an open PR, 10 minutes for a merged or closed one, 15 s for a failed
 * read. A failed read is ALWAYS reported as `unreadable`; an older "passed" is
 * never shown in its place. The caller may ask for a fresh read (`refresh`),
 * honoured at most once per 15 s per PR.
 */
import { reviewVerdictShown, runStopOf, type RunStopInput } from '../../../shared/run-stop.js'
import type { Database } from 'better-sqlite3'
import type { Objective } from '@operationkit/shared'
import type { ExecFn } from './ci-green-gate-decide.js'
import { readPrFacts } from './status-claims-check.js'
import { parseRepoFromPrUrl } from './objective-prs.js'
import { ArtifactError, readArtifact } from './live-artifacts.js'
import { redactLive } from './live-redaction.js'
import { reviewStageOf } from '../../../shared/bot-work.js'
import { recheckKindFor, reviewRequestRefusal } from './ai-review-backfill.js'
import { buildCardDelivery, type DeliveryDeps } from './delivery-status.js'
import type {
  CardVerification,
  VerificationArtifact,
  VerificationChecks,
  VerificationPr,
  VerificationPrState,
  VerificationReview,
} from '../../../shared/card-verification.js'

/** At most this many of a card's PRs are read from GitHub for one answer (newest first). */
export const MAX_LIVE_PRS = 5
export const OPEN_PR_TTL_MS = 60_000
export const SETTLED_PR_TTL_MS = 10 * 60_000
export const FAILED_READ_TTL_MS = 15_000
/** A forced refresh re-reads a PR at most this often. */
export const MIN_REFRESH_MS = 15_000
export const FINDINGS_MAX_CHARS = 6000
export const ARTIFACT_PREVIEW_BYTES = 2400
const CACHE_MAX_ENTRIES = 500

interface LiveRead {
  at: number
  /** Live GitHub state (open | merged | closed) or null when unreadable. */
  state: VerificationPrState | null
  checks: VerificationChecks
}

const cache = new Map<string, LiveRead>()
const inFlight = new Map<string, Promise<LiveRead>>()

/** Test hook: forget every cached GitHub read. */
export function resetVerificationCache(): void {
  cache.clear()
  inFlight.clear()
}

function ttlFor(r: LiveRead): number {
  if (r.checks.state === 'unreadable') return FAILED_READ_TTL_MS
  return r.state === 'open' ? OPEN_PR_TTL_MS : SETTLED_PR_TTL_MS
}

function liveState(s: string | null): VerificationPrState | null {
  if (s === 'OPEN') return 'open'
  if (s === 'MERGED') return 'merged'
  if (s === 'CLOSED') return 'closed'
  return null
}

const UNREADABLE = 'GitHub could not be read just now, so the checks are not known.'

async function readLive(exec: ExecFn, repo: string, n: number, now: () => number): Promise<LiveRead> {
  const f = await readPrFacts(exec, repo, n)
  const state = liveState(f.state)
  if (f.error || !state || f.ci == null) {
    return { at: now(), state: null, checks: { state: 'unreadable', failed: [], pending: [], merge_state: null, checked_at: null, reason: UNREADABLE } }
  }
  const checkState = f.ci === 'green' ? 'passed' : f.ci === 'fail' ? 'failed' : f.ci
  return {
    at: now(),
    state,
    checks: {
      state: checkState,
      failed: f.failed,
      pending: f.pending,
      merge_state: state === 'open' ? f.merge : null,
      checked_at: new Date(now()).toISOString(),
    },
  }
}

export interface VerificationDeps {
  /** The `gh` runner for one card + repo. Default: `cardGithubExec` (server login, else the card owner's connection). */
  execFor?: (objectiveId: number, repo: string) => ExecFn
  now?: () => number
  /** Ask GitHub again even when a recent read is cached (still at most once per MIN_REFRESH_MS per PR). */
  refresh?: boolean
  /** obj 902857: the shipping pipeline's own sources (tests inject them). */
  delivery?: DeliveryDeps
}

async function livePr(objectiveId: number, repo: string, n: number, deps: Required<Pick<VerificationDeps, 'execFor' | 'now'>> & { refresh: boolean }): Promise<LiveRead> {
  const key = `${repo.toLowerCase()}#${n}`
  const hit = cache.get(key)
  const age = hit ? deps.now() - hit.at : Infinity
  if (hit && age < (deps.refresh ? Math.min(MIN_REFRESH_MS, ttlFor(hit)) : ttlFor(hit))) return hit
  const running = inFlight.get(key)
  if (running) return running
  const p = readLive(deps.execFor(objectiveId, repo), repo, n, deps.now)
    .then(r => {
      // Never keep an older "passed" behind a failed read: the newest read always replaces it.
      cache.delete(key)
      cache.set(key, r)
      if (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value as string)
      return r
    })
    .finally(() => { inFlight.delete(key) })
  inFlight.set(key, p)
  return p
}

interface PrRow { pr_number: number; pr_url: string | null; repo: string | null; title: string | null; state: string }

function storedState(s: string | null | undefined): VerificationPrState {
  return s === 'open' || s === 'merged' || s === 'closed' ? s : 'unknown'
}

function prRows(db: Database, card: Objective): PrRow[] {
  let rows: PrRow[] = []
  try {
    rows = db.prepare(
      'SELECT pr_number, pr_url, repo, title, state FROM objective_prs WHERE objective_id = ? ORDER BY created_at DESC, id DESC',
    ).all(card.id) as PrRow[]
  } catch { /* no PR table in a partial env */ }
  const own = card.pr_number != null ? Number(card.pr_number) : null
  if (card.pr_url && own != null && Number.isInteger(own) && !rows.some(r => r.pr_number === own)) {
    rows.unshift({ pr_number: own, pr_url: card.pr_url, repo: null, title: null, state: 'unknown' })
  }
  return rows
}

/**
 * obj 902852 — can an AI review be asked for from here? Read from the card and
 * its activity only (no GitHub call): no verdict yet, or a verdict the request
 * route re-checks on the same commit. A stale verdict (the pull request moved)
 * is re-reviewed by the ordinary flow and gets no button.
 */
function reviewRequestOf(db: Database, card: Objective, hasVerdict: boolean): 'first' | 'again' | null {
  type Row = Parameters<typeof reviewRequestRefusal>[0]
  try {
    // Refused unless the card sits in `review` (so never while a reviewer runs).
    if (reviewRequestRefusal(card as unknown as Row, { ignoreVerdict: true })) return null
    if (!hasVerdict) return 'first'
    return recheckKindFor(db, card as unknown as Row) ? 'again' : null
  } catch {
    return null
  }
}

function reviewOf(db: Database, card: Objective, hasPr: boolean): VerificationReview {
  // obj 904958: a runner stop (time / cost limit) is not a review verdict; old rows are read the same way.
  const stop = runStopOf(card as unknown as RunStopInput)
  const verdict = reviewVerdictShown(card as unknown as RunStopInput)
  // An old limit-stop row holds the runner's text in the findings column: that is not a review finding.
  const raw = stop?.legacy ? '' : typeof card.ai_review_findings === 'string' ? card.ai_review_findings.trim() : ''
  const redacted = raw ? redactLive(raw).text : ''
  const stage = reviewStageOf({ ...(card as unknown as Record<string, unknown>), has_pr: hasPr } as Parameters<typeof reviewStageOf>[0])
  const pending = verdict == null && stage === 'awaiting_ai_review'
  return {
    verdict,
    stop: stop?.text ?? null,
    findings: redacted ? redacted.slice(0, FINDINGS_MAX_CHARS) : null,
    findings_truncated: redacted.length > FINDINGS_MAX_CHARS,
    pending,
    request: reviewRequestOf(db, card, verdict != null),
    iteration: Number(card.ai_review_iteration) || 0,
    head_sha: card.ai_review_head_sha ?? null,
  }
}

function artifactOf(objectiveId: number): VerificationArtifact {
  try {
    const a = readArtifact(objectiveId, 'ARTIFACT.md', { maxBytes: ARTIFACT_PREVIEW_BYTES })
    return { exists: true, preview: a.content, truncated: a.truncated, size: a.size, modified_at: a.modified_at }
  } catch (err) {
    // A file that is there but cannot be shown as text (binary) still exists.
    if (err instanceof ArtifactError && err.status === 415) return { exists: true, preview: null, truncated: false, size: null, modified_at: null }
    return { exists: false, preview: null, truncated: false, size: null, modified_at: null }
  }
}

/** The caller has ALREADY checked the viewer may read `card` (`canReadObjective`). */
export async function buildCardVerification(db: Database, card: Objective, deps: VerificationDeps = {}): Promise<CardVerification> {
  const now = deps.now ?? Date.now
  let execFor = deps.execFor
  if (!execFor) {
    const { cardGithubExec } = await import('./card-github-exec.js')
    execFor = (id, repo) => cardGithubExec(db, id, repo).exec
  }
  const rows = prRows(db, card)
  const prs: VerificationPr[] = await Promise.all(rows.map(async (r, i): Promise<VerificationPr> => {
    const repo = r.repo || parseRepoFromPrUrl(r.pr_url)
    const base = { number: r.pr_number, url: r.pr_url, repo: repo ?? null, title: r.title, state: storedState(r.state) }
    const blank = { failed: [], pending: [], merge_state: null, checked_at: null }
    if (i >= MAX_LIVE_PRS) {
      return { ...base, checks: { ...blank, state: 'not_read', reason: `Only the newest ${MAX_LIVE_PRS} pull requests are checked here.` } }
    }
    if (!repo) {
      return { ...base, checks: { ...blank, state: 'unreadable', reason: 'This pull request has no repository recorded, so its checks cannot be read.' } }
    }
    let live: LiveRead
    try {
      live = await livePr(card.id, repo, r.pr_number, { execFor: execFor!, now, refresh: !!deps.refresh })
    } catch {
      live = { at: now(), state: null, checks: { ...blank, state: 'unreadable', reason: UNREADABLE } }
    }
    // GitHub's answer of a moment ago is newer than the stored row (display only; the stored row is the sweep's to fix).
    return { ...base, state: live.state ?? base.state, checks: live.checks }
  }))
  // obj 902857: a failed pipeline read never takes the strip down with it.
  let delivery: CardVerification['delivery'] = null
  if (rows.length > 0) {
    try {
      delivery = await buildCardDelivery(db, card, { now, refresh: !!deps.refresh, ...deps.delivery })
    } catch {
      delivery = null
    }
  }
  return {
    objective_id: card.id,
    status: card.status,
    prs,
    review: reviewOf(db, card, rows.length > 0),
    artifact: artifactOf(card.id),
    delivery,
  }
}
