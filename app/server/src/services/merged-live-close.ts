/**
 * obj 902838 — a review card whose PR is merged AND live closes as done.
 *
 * On 2026-12-10, 22 operationkit cards sat in `review`, several with their PR
 * long merged (#902476, #901940, #901409). The merged-PR webhook
 * (`closeCardsForMergedPr`) and the missed-webhook refresh (obj 902811,
 * `refreshOpenPrStates`) close a card only at the moment its PR row moves off
 * `open`. A card whose PR row was ALREADY recorded merged (the card was
 * `working` then, or a fail verdict held it, or the merge predates those
 * fixes) is never looked at again.
 *
 * This sweep looks at exactly those cards, and only for this install's OWN repo
 * (`selfRepo()`), where "live" has a meaning:
 *  - card in `review`, not deleted, not a Strategy, not a reserved PR, latest
 *    AI review not `fail`;
 *  - Operator's sign-off is respected: never a starred card (when the board has a
 *    `starred` column) and never a card with an OPEN decision;
 *  - GitHub says the card's own PR is MERGED, and its merge commit is contained
 *    in the LIVE commit (`compare <merge>...<live>` is `identical` or `ahead`).
 *    A merge that is not deployed yet is left alone: merged is not live.
 *
 * The move goes through `runStatusChange` (every completion gate still
 * applies), acted as the first admin, pathway `pr-merged-live`. One card line
 * per close. At most {@link MERGED_LIVE_BATCH} cards per pass, each re-asked
 * at most every {@link MERGED_LIVE_RECHECK_MS}. Never throws.
 * Kill switch: `settings.merged_live_close_enabled = '0'`.
 */
import type Database from 'better-sqlite3'
import type { Objective, User } from '@operationkit/shared'
import type { AuthRequest } from '../middleware/auth.js'
import { repoFromPrUrl } from './ci-green-gate-run.js'
import { loadReservedPrs, reservedPrMatch, type ReservedPr } from './grant-merge.js'
import { latestReviewVerdict } from './merged-pr-close.js'
import { logActivity } from './activity-log.js'

export type GhExec = (args: string[]) => Promise<string>

export const MERGED_LIVE_CLOSE_ENABLED_KEY = 'merged_live_close_enabled'
export const MERGED_LIVE_CLOSE_PATHWAY = 'pr-merged-live'
export const MERGED_LIVE_BATCH = 10
export const MERGED_LIVE_RECHECK_MS = 30 * 60 * 1000

const SHA40 = /^[0-9a-f]{40}$/

export interface MergedLiveCandidate {
  id: number
  pr_number: number
  pr_url: string
  starred: number | null
  open_decisions: number
}

export interface MergedLiveResult {
  objectiveId: number
  outcome: 'closed' | 'skipped' | 'refused'
  reason: string
}

export interface MergedLiveDeps {
  gh: GhExec
  /** This install's own repo, `owner/name`. Empty = nothing is live-checkable. */
  repo: string
  /** The live commit (40-char sha) or null when unknown. */
  liveSha: string | null
  now?: number
  reserved?: readonly ReservedPr[]
  /** The status move. Defaults to `runStatusChange` as the first admin. */
  close?: (cardId: number) => Promise<{ ok: boolean; error?: string }>
}

const lastAsked = new Map<number, number>()

/** Test hook: forget when each card was last asked. */
export function resetMergedLiveClose(): void {
  lastAsked.clear()
}

/**
 * Cards in `review` on `repo` with a PR, no open decision and no star, oldest
 * update first. Pure SQL, no GitHub.
 */
export function mergedLiveCandidates(db: Database.Database, repo: string): MergedLiveCandidate[] {
  const cols = new Set((db.prepare('PRAGMA table_info(objectives)').all() as Array<{ name: string }>).map(c => c.name))
  const star = cols.has('starred') ? 'o.starred' : 'NULL'
  const rows = db.prepare(
    `SELECT o.id, o.pr_number, o.pr_url, ${star} AS starred,
            (SELECT COUNT(*) FROM decisions d WHERE d.objective_id = o.id AND d.state = 'open') AS open_decisions
       FROM objectives o
      WHERE o.status = 'review' AND o.deleted_at IS NULL AND COALESCE(o.is_strategy, 0) = 0
        AND o.pr_number IS NOT NULL AND o.pr_number > 0 AND o.pr_url IS NOT NULL
      ORDER BY o.updated_at ASC, o.id ASC`,
  ).all() as MergedLiveCandidate[]
  const want = repo.toLowerCase()
  return rows.filter(r => (repoFromPrUrl(r.pr_url) ?? '').toLowerCase() === want && !r.starred && Number(r.open_decisions) === 0)
}

/** The merge commit of a MERGED PR, or null (open, closed, unreadable). */
export async function readMergeCommit(gh: GhExec, repo: string, pr: number): Promise<string | null> {
  try {
    const j = JSON.parse((await gh(['pr', 'view', String(pr), '--repo', repo, '--json', 'state,mergeCommit'])) || '{}') as {
      state?: string
      mergeCommit?: { oid?: string } | null
    }
    if (j.state !== 'MERGED') return null
    const oid = String(j.mergeCommit?.oid ?? '').toLowerCase()
    return SHA40.test(oid) ? oid : null
  } catch {
    return null
  }
}

/** True only when GitHub says `live` contains `merge`. Unreadable = false (never close on a guess). */
export async function liveContains(gh: GhExec, repo: string, merge: string, live: string): Promise<boolean> {
  if (merge === live) return true
  try {
    const j = JSON.parse((await gh(['api', `repos/${repo}/compare/${merge}...${live}`, '--jq', '{status: .status}'])) || '{}') as { status?: string }
    return j.status === 'identical' || j.status === 'ahead'
  } catch {
    return false
  }
}

async function defaultClose(db: Database.Database, cardId: number): Promise<{ ok: boolean; error?: string }> {
  const admin = db.prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get() as User | undefined
  if (!admin) return { ok: false, error: 'no admin user to act as' }
  const { runStatusChange } = await import('./objectives-status-service.js')
  const req = { user: admin, headers: {}, authVia: 'session' } as unknown as AuthRequest
  const r = await runStatusChange(req, cardId, 'done', {
    actor: 'server:pr-merged-live (PR merged and deployed)',
    pathway: MERGED_LIVE_CLOSE_PATHWAY,
    humanTerminal: false,
  })
  return r.code === 200 ? { ok: true } : { ok: false, error: (r.body as { error?: string } | undefined)?.error ?? `status ${r.code}` }
}

/** One pass. */
export async function closeMergedLiveReviewCards(db: Database.Database, deps: MergedLiveDeps): Promise<MergedLiveResult[]> {
  const out: MergedLiveResult[] = []
  try {
    const flag = db.prepare('SELECT value FROM settings WHERE key = ?').get(MERGED_LIVE_CLOSE_ENABLED_KEY) as { value?: string } | undefined
    if (String(flag?.value ?? '').trim() === '0') return out
  } catch { /* no settings table = default on */ }
  const repo = String(deps.repo || '').trim().toLowerCase()
  const live = String(deps.liveSha ?? '').trim().toLowerCase()
  if (!repo || !SHA40.test(live)) return out
  const now = deps.now ?? Date.now()
  const reserved = deps.reserved ?? loadReservedPrs()
  const close = deps.close ?? (id => defaultClose(db, id))
  let asked = 0
  for (const c of mergedLiveCandidates(db, repo)) {
    if (asked >= MERGED_LIVE_BATCH) break
    const at = lastAsked.get(c.id)
    if (at != null && now - at < MERGED_LIVE_RECHECK_MS) continue
    const card = db.prepare('SELECT * FROM objectives WHERE id = ?').get(c.id) as Objective | undefined
    if (!card) continue
    if (reservedPrMatch(card, reserved)) { out.push({ objectiveId: c.id, outcome: 'skipped', reason: 'reserved PR' }); continue }
    if (latestReviewVerdict(db, card) === 'fail') { out.push({ objectiveId: c.id, outcome: 'skipped', reason: 'latest AI review is fail' }); continue }
    asked++
    lastAsked.set(c.id, now)
    const merge = await readMergeCommit(deps.gh, repo, c.pr_number)
    if (!merge) { out.push({ objectiveId: c.id, outcome: 'skipped', reason: 'PR not merged (or unreadable)' }); continue }
    if (!(await liveContains(deps.gh, repo, merge, live))) {
      out.push({ objectiveId: c.id, outcome: 'skipped', reason: `merge ${merge.slice(0, 12)} is not live yet` })
      continue
    }
    // Re-read right before the move: a decision raised or a status change while we asked GitHub wins.
    const still = mergedLiveCandidates(db, repo).some(x => x.id === c.id)
    if (!still) { out.push({ objectiveId: c.id, outcome: 'skipped', reason: 'card changed while checking' }); continue }
    const r = await close(c.id)
    if (!r.ok) { out.push({ objectiveId: c.id, outcome: 'refused', reason: r.error ?? 'status change refused' }); continue }
    lastAsked.delete(c.id)
    try {
      logActivity({
        project: card.project || 'operationkit',
        workspace: card.workspace ?? undefined,
        objective_id: card.id,
        event_type: 'decision',
        title: `PR #${c.pr_number} (${repo}) is merged and live at ${live.slice(0, 12)}, so card #${card.id} is done`,
        metadata: { kind: 'merged_live_close', repo, pr_number: c.pr_number, merge_sha: merge, live_sha: live },
      })
    } catch { /* the feed never decides the move */ }
    out.push({ objectiveId: c.id, outcome: 'closed', reason: `PR #${c.pr_number} merged and live` })
  }
  return out
}

export const MERGED_LIVE_SWEEP_INTERVAL_MS = 5 * 60 * 1000
let lastSweepAt = 0

/** The live commit as the app can read it: the host watcher's source HEAD, else the image's GIT_SHA. */
export async function readLiveSha(): Promise<string | null> {
  try {
    const { readWatcherHeartbeat } = await import('./delivery-loop/host-watcher.js')
    const { resolveLiveCommit } = await import('./delivery-loop/deploy.js')
    const hb = readWatcherHeartbeat((process.env.CC_DEV_OPS_DATA_DIR || '/app/data').replace(/\/+$/, ''))
    return resolveLiveCommit({ ok: false }, process.env, () => {}, hb.head).sha
  } catch {
    return null
  }
}

/** The repo whose merges can be live: this install's own (`HARNESS_REPO`), else the delivery loop's repo setting. */
export async function readSelfRepo(db: Database.Database): Promise<string> {
  try {
    const { selfRepo } = await import('./auto-deploy.js')
    const own = selfRepo()
    if (own) return own
  } catch { /* fall through */ }
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'delivery_loop_repo'").get() as { value?: string } | undefined
    const v = String(row?.value ?? '').trim()
    return /^[\w.-]+\/[\w.-]+$/.test(v) ? v : ''
  } catch {
    return ''
  }
}

/** Poller wiring, throttled to {@link MERGED_LIVE_SWEEP_INTERVAL_MS}. Never throws. */
export async function sweepMergedLiveReviewCards(db: Database.Database, opts: { gh: GhExec }): Promise<MergedLiveResult[]> {
  const now = Date.now()
  if (now - lastSweepAt < MERGED_LIVE_SWEEP_INTERVAL_MS) return []
  lastSweepAt = now
  try {
    const results = await closeMergedLiveReviewCards(db, { gh: opts.gh, repo: await readSelfRepo(db), liveSha: await readLiveSha(), now })
    for (const r of results) if (r.outcome === 'closed') console.log(`[merged-live-close] card #${r.objectiveId}: ${r.reason}`)
    return results
  } catch (err) {
    console.error('[merged-live-close] sweep failed:', (err as Error).message)
    return []
  }
}
