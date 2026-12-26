// GitHub webhook receiver for the "What's Shipping" changelog (obj 937).
//
// Mounted by the lead at `/api/webhooks/github` with a RAW body parser so
// `req.body` is a Buffer (required for HMAC signature verification). Handles
// `pull_request` closed+merged events → collectFromMergedPR.

import { Router } from 'express'
import type { Request, Response } from 'express'
import crypto from 'crypto'
import { collectFromMergedPR, type MergedPRPayload } from '../services/changelog.js'
import { enqueuePreviewDeploy, enqueuePreviewTeardown, kickHostDrain } from '../services/preview-spool.js'
import { handleExternalCheckEvent } from '../services/external-remediation-act.js'
import { autoLinkPullRequest } from '../services/external-remediation-resolve.js'
import { recordPRTerminalState } from '../services/objective-prs.js'
import { closeCardsForMergedPr } from '../services/merged-pr-close.js'
import {
  parseDevRefs,
  resolveDevItemsFromBranch,
  resolveWorkspaceFromRepo,
  upsertDevItemPr,
  setDevItemPrState,
  advanceDevItemToInProgress,
  shipDevItem,
  addNote,
  devRef,
  type DevRef,
} from '../services/dev-items.js'
import { isAutoDeployEnabled, shouldAutoDeploy, triggerAutoDeploy, recordingSpawnDeploy, selfRepo, recordAutoDeploySkip, autoDeploySkipReason, AUTO_DEPLOY_SKIP_REASONS } from '../services/auto-deploy.js'
import { getDb } from '../db/index.js'
import { decideMergeAutoDeploy, skippedDeployLine } from '../services/merge-deploy-gate.js'
import { isCodeHealthPr } from '../services/code-health.js'
import { sendFollowUp } from '../services/session-manager.js'
import { broadcast } from '../ws/index.js'

const router = Router()

// ── Delivery-id dedupe (api.md §6.5) ────────────────────────────────────────
//
// DEVIATION FROM THE SPEC, STATED PLAINLY. §6.5 asks for a
// `github_webhook_deliveries(delivery_id PRIMARY KEY, …)` table. This wave does
// not own `db/index.ts`, so the guard is implemented as a BOUNDED IN-PROCESS
// LRU of recent `x-github-delivery` ids instead.
//
// What that costs, precisely: the set is per-process and resets on every
// restart, and it would not be shared by a second API process. It is therefore
// a RETRY-STORM GUARD, not a correctness guarantee. Correctness comes from the
// writes themselves: `dev_item_prs` is an upsert on
// UNIQUE(dev_item_id, repo, pr_number) with a monotonic state transition,
// `advanceDevItemToInProgress` is a guarded transition, `shipDevItem` is a
// no-op on an already-shipped item and never overwrites `closed_at`, and
// `changelog_entries` has UNIQUE(repo, pr_number) so `collectFromMergedPR`
// cannot double-insert. Replaying a delivery after a restart is therefore
// still safe; it is merely wasteful. Swap this for the table when db/index.ts
// is in scope.
const DELIVERY_CACHE_MAX = 1000
const seenDeliveries = new Set<string>()

/** Returns true when this delivery id has already been processed by THIS
 *  process. Insertion order is Set iteration order, so evicting the first key
 *  is an exact LRU-by-arrival eviction. */
function isDuplicateDelivery(deliveryId: string | undefined): boolean {
  if (!deliveryId) return false
  if (seenDeliveries.has(deliveryId)) return true
  seenDeliveries.add(deliveryId)
  if (seenDeliveries.size > DELIVERY_CACHE_MAX) {
    const oldest = seenDeliveries.values().next().value
    if (oldest !== undefined) seenDeliveries.delete(oldest)
  }
  return false
}

/** Test seam — the set is module-global and would otherwise leak across specs. */
export function resetDeliveryDedupe(): void {
  seenDeliveries.clear()
}

function rawBody(req: Request): Buffer {
  const b = req.body as unknown
  if (Buffer.isBuffer(b)) return b
  if (typeof b === 'string') return Buffer.from(b, 'utf8')
  // Fallback: re-serialize a parsed object (signature check will then fail,
  // which is the safe outcome if a JSON parser was wrongly mounted upstream).
  return Buffer.from(b ? JSON.stringify(b) : '', 'utf8')
}

/** The ONE way to accept an unsigned delivery: a dev/test process that ALSO opts
 *  in with `GITHUB_WEBHOOK_ALLOW_UNSIGNED=1`. Production never gets it, whatever
 *  the opt-in says, and a missing secret alone is never enough (obj 902230). */
export function unsignedWebhooksAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const nodeEnv = env.NODE_ENV
  return (nodeEnv === 'test' || nodeEnv === 'development') && env.GITHUB_WEBHOOK_ALLOW_UNSIGNED === '1'
}

export type SignatureResult =
  | { ok: true; insecure: boolean }
  | { ok: false; status: 401 | 503; error: 'invalid signature' | 'webhook secret not configured' }

/** Verify x-hub-signature-256 against the raw body. FAILS CLOSED: with no
 *  `GITHUB_WEBHOOK_SECRET` (unset or empty) every delivery is refused 503,
 *  unless `unsignedWebhooksAllowed()` (dev/test opt-in only). A missing or
 *  wrong signature is a 401. The comparison is timing-safe. */
export function verifySignature(req: Request, body: Buffer, env: NodeJS.ProcessEnv = process.env): SignatureResult {
  const secret = env.GITHUB_WEBHOOK_SECRET
  if (!secret) {
    if (unsignedWebhooksAllowed(env)) {
      console.warn('[github-webhook] GITHUB_WEBHOOK_SECRET unset — accepting unverified (dev/test opt-in GITHUB_WEBHOOK_ALLOW_UNSIGNED=1)')
      return { ok: true, insecure: true }
    }
    console.error('[github-webhook] REJECTED delivery: GITHUB_WEBHOOK_SECRET is not configured — refusing every webhook until it is set')
    return { ok: false, status: 503, error: 'webhook secret not configured' }
  }
  const header = req.header('x-hub-signature-256') || ''
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex')
  const a = Buffer.from(header)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return { ok: false, status: 401, error: 'invalid signature' }
  try {
    if (crypto.timingSafeEqual(a, b)) return { ok: true, insecure: false }
  } catch { /* fall through to 401 */ }
  return { ok: false, status: 401, error: 'invalid signature' }
}

interface GithubPRPayload {
  action?: string
  number?: number
  pull_request?: {
    merged?: boolean
    html_url?: string
    merge_commit_sha?: string | null
    merged_at?: string | null
    title?: string
    body?: string | null
    user?: { login?: string }
    merged_by?: { login?: string } | null
    labels?: Array<{ name?: string }>
    base?: { ref?: string }
    head?: { ref?: string }
  }
  repository?: { full_name?: string }
}

/** One log line for a duplicate delivery of a merged-PR event. Never throws. */
function logDuplicateMergedPr(body: Buffer, deliveryId: string | undefined): void {
  try {
    const p = JSON.parse(body.toString('utf8')) as GithubPRPayload
    if (!(p.action === 'closed' && p.pull_request?.merged === true)) return
    // Constant format string: request text is only ever an argument (CodeQL js/tainted-format-string).
    console.log(
      '[github-webhook] duplicate delivery %s of merged PR %s#%s: the other copy of this event (repo and organisation hooks both send it) was already handled; nothing done for this copy.',
      deliveryId ?? '(no id)',
      p.repository?.full_name || '(unknown repo)',
      Number(p.number || 0),
    )
  } catch {
    /* not JSON: nothing to say about a duplicate */
  }
}

router.post('/', (req: Request, res: Response) => {
  try {
    const body = rawBody(req)
    const sig = verifySignature(req, body)
    if (!sig.ok) {
      return res.status(sig.status).json({ ok: false, error: sig.error })
    }

    const event = req.header('x-github-event') || ''

    // Retry-storm guard (api.md §6.5). Runs AFTER the HMAC check so an unsigned
    // caller can never poison the cache, and BEFORE any handler so a replay
    // costs nothing. Never a 4xx: a duplicate is a successful no-op.
    const deliveryId = req.header('x-github-delivery') || undefined
    if (isDuplicateDelivery(deliveryId)) {
      // obj 905025: two hooks (repo and organisation) deliver the same pull_request
      // event with the same delivery id, so one copy always lands here. Say so for a
      // merged PR, so the log shows which copy did the work. No deploy record here:
      // the copy that was handled writes it.
      if (event === 'pull_request') logDuplicateMergedPr(body, deliveryId)
      return res.status(200).json({ ok: true, duplicate: true, delivery: deliveryId })
    }

    if (event === 'ping') {
      return res.status(200).json({ ok: true })
    }

    // External-CI auto-remediation (obj 1960): catch third-party REQUIRED check
    // failures (GitHub Actions / Vercel) on a PR linked to an objective and drive a
    // bounded diagnose→fix→push→revalidate loop on that objective's session. Ships
    // DARK behind AUTO_REMEDIATION_ENABLED (default OFF). This is fire-and-forget:
    // the heavy lifting (gh log fetch + session resume) runs async so the webhook
    // answers 200 immediately and never retry-storms; handleExternalCheckEvent has
    // its own try/catch and never throws. Coordinates with the harness/test-agent
    // gate by ignoring the harness/* status namespace (see external-remediation.ts).
    if (event === 'check_run' || event === 'check_suite' || event === 'workflow_run' || event === 'status') {
      let payload: Record<string, unknown> = {}
      try {
        payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      } catch {
        return res.status(200).json({ ok: false, error: 'invalid JSON body' })
      }
      void handleExternalCheckEvent(event, payload, {
        db: getDb(),
        sendFollowUp,
        broadcast,
      }).catch((err) => {
        console.error('[github-webhook] external-remediation async error:', (err as Error).message)
      })
      return res.status(200).json({ ok: true, event })
    }

    if (event !== 'pull_request') {
      return res.status(200).json({ ok: true, ignored: event })
    }

    let payload: GithubPRPayload
    try {
      payload = JSON.parse(body.toString('utf8')) as GithubPRPayload
    } catch {
      return res.status(200).json({ ok: false, error: 'invalid JSON body' })
    }

    const pr = payload.pull_request

    // The PR body is read by TWO consumers — parseDevRefs() here and
    // parseWhatsShipping() inside collectFromMergedPR — so it is pulled into a
    // single local rather than re-read off the payload in each service
    // (api.md §6.1).
    const prBody = pr?.body ?? ''
    const repoFullName = payload.repository?.full_name || ''
    const eventPrNumber = Number(payload.number || 0)

    /**
     * Resolve the `DEV-<id>` refs this PR carries. Explicit body refs ALWAYS
     * win; the branch-name fallback runs only when the body carried none
     * (api.md §6.4). Fallback refs are `verb:'refs'` by construction, so they
     * can advance an item to in_progress but never ship it.
     *
     * Never throws: a malformed body or an unreadable DB degrades to "no refs",
     * which leaves the pre-existing objective/changelog paths untouched.
     */
    const resolveRefs = (): { refs: DevRef[]; linkSource: 'pr_body' | 'manual' } => {
      try {
        const bodyRefs = parseDevRefs(prBody)
        if (bodyRefs.length) return { refs: bodyRefs, linkSource: 'pr_body' }
        // The enum is manual|pr_body|objective — there is no `branch` value and
        // adding one is not worth a schema change (api.md §6.4).
        return { refs: resolveDevItemsFromBranch(pr?.head?.ref), linkSource: 'manual' }
      } catch (e) {
        console.warn('[github-webhook] DEV-ref parse failed:', (e as Error).message)
        return { refs: [], linkSource: 'pr_body' }
      }
    }

    // PR auto-link (obj 702632, gap B): sessions push branches without registering
    // them, leaving pr_number/pr_url/branch_name NULL on the objective — so later
    // check_run/workflow_run failures can't resolve an owner. On opened/reopened/
    // synchronize, stamp the linkage onto the owning objective (resolved by exact
    // branch_name, then the branch-parsed objective id). NULL-only writes; a
    // conflicting existing link is logged, never overwritten. Best-effort — a link
    // failure must never fail the webhook.
    if ((payload.action === 'opened' || payload.action === 'reopened' || payload.action === 'synchronize') && pr) {
      let autoLinkedObjectiveId: number | undefined
      try {
        const linkResult = autoLinkPullRequest(getDb(), {
          repoFullName: payload.repository?.full_name || '',
          prNumber: Number(payload.number || 0),
          prUrl: pr.html_url || null,
          branch: pr.head?.ref || null,
        })
        autoLinkedObjectiveId = linkResult.objectiveId
      } catch (e) {
        console.warn('[github-webhook] PR auto-link failed:', (e as Error).message)
      }

      // Auto-provision the PR preview on opened/reopened (obj 719327, closing
      // the gap flagged 2026-08-14: enqueuePreviewDeploy's ONLY other caller is
      // POST /api/internal/pr-created, which a worker that opens its PR with
      // plain `gh pr create` never hits — that PR's pr-N.cc.example.com URL
      // then NEVER points at anything, and a reviewer's TLS probe against it
      // reads as a platform-wide outage instead of "nobody provisioned this
      // one". This is the webhook-side fallback so provisioning no longer
      // depends on the worker remembering to call pr-created. Scoped to this
      // repo ONLY — preview-deploy.sh does `git fetch origin <branch>` inside
      // THIS repo's checkout, so enqueuing a deploy for any other org repo's
      // PR fails every time with exit 128 and litters `.failed/` with dead
      // jobs (documented 2026-08-14). Deliberately excludes `synchronize`
      // (fires on every push) to avoid a full rebuild+redeploy per commit —
      // the initial deploy already builds the branch HEAD at open time, and a
      // preview going stale after further pushes is a separate, pre-existing
      // gap, not one this fix needs to close.
      if (
        (payload.action === 'opened' || payload.action === 'reopened') &&
        repoFullName === selfRepo()
      ) {
        try {
          const prNumber = Number(payload.number || 0)
          const branch = pr.head?.ref || null
          if (enqueuePreviewDeploy(prNumber, branch, autoLinkedObjectiveId)) kickHostDrain()
        } catch (e) {
          console.warn('[github-webhook] preview auto-provision failed:', (e as Error).message)
        }
      }

      // Universal Development linkage (api.md §6.2). Independent of the
      // objective auto-link above: an item may have no objective at all, and an
      // objective's own PR row is still owned by objective_prs. No cross-table
      // copying — A2 unions the two and dedupes on (repo, pr_number).
      try {
        const { refs, linkSource } = resolveRefs()
        for (const ref of refs) {
          try {
            // `synchronize` fires on EVERY push to the branch, so this must be
            // an upsert, never an insert.
            const linked = upsertDevItemPr({
              devItemId: ref.id,
              repo: repoFullName,
              prNumber: eventPrNumber,
              prUrl: pr.html_url || null,
              state: 'open',
              linkSource,
            })
            if (!linked) {
              // A typo like DEV-99999 must log and continue, never 500.
              console.warn(`[github-webhook] unknown ${devRef(ref.id)} in ${repoFullName}#${eventPrNumber} — skipped`)
              continue
            }
            advanceDevItemToInProgress(ref.id)
          } catch (e) {
            console.warn(`[github-webhook] dev_item_prs link failed for ${devRef(ref.id)}:`, (e as Error).message)
          }
        }
      } catch (e) {
        console.warn('[github-webhook] dev-item PR linkage failed:', (e as Error).message)
      }
    }

    // Tear down the PR preview on ANY close — merged OR closed-unmerged (obj
    // 1452). This is the canonical teardown trigger; it frees the preview
    // container, Caddy site, worktree and per-PR DB the moment the PR closes.
    // Best-effort and idempotent (no-op against a missing preview).
    if (payload.action === 'closed' && pr) {
      const prNumber = Number(payload.number || 0)
      if (prNumber > 0 && enqueuePreviewTeardown(prNumber)) kickHostDrain()

      // Record the PR's terminal state for the per-objective PR log (obj 2300),
      // durably and idempotently (obj 900309): merged=true → 'merged', otherwise
      // closed-unmerged → 'closed'. Matched by (repo, pr_number).
      //
      // The outcome is LOGGED, always. On 2026-11-08 a merged delivery for #651
      // returned HTTP 200 while objective_prs.state stayed 'open', and the only
      // instrumentation on this path was a console.warn that fires on a throw —
      // so "accepted" and "recorded" were indistinguishable after the fact. They
      // are now two separate, separately-visible facts.
      try {
        const repo = payload.repository?.full_name || ''
        if (repo && prNumber > 0) {
          const rec = recordPRTerminalState({
            repo,
            prNumber,
            state: pr.merged === true ? 'merged' : 'closed',
            mergedAt: pr.merged_at ?? null,
            deliveryId,
          })
          if (!rec) {
            console.error(`[github-webhook] objective_prs: NO RECORD written for ${repo}#${prNumber}`)
          } else {
            console.log(
              `[github-webhook] objective_prs ${repo}#${prNumber} → ${rec.state}` +
                ` (rows ${rec.rowsUpdated}/${rec.rowsMatched}` +
                `${rec.replay ? ', replay' : ''}${rec.downgradeRefused ? ', downgrade refused' : ''})`,
            )
            // 0 matched rows is not an error — the card may link its PR later, and
            // the durable record is replayed onto the row when it appears — but it
            // IS worth seeing, because a persistent run of these means PR reporting
            // is broken upstream.
            if (rec.rowsMatched === 0) {
              console.warn(
                `[github-webhook] ${repo}#${prNumber} ${rec.state} with no objective_prs row yet — recorded for replay`,
              )
            }
          }
        }
      } catch (e) {
        console.error('[github-webhook] objective_prs state update failed:', (e as Error).message)
      }

      // obj 901454 — a merge done by hand on GitHub is the card's sign-off: move the
      // card whose own PR this is from review to done. Async and best-effort; it
      // never fails the delivery (closeCardsForMergedPr never throws).
      if (pr.merged === true && prNumber > 0 && payload.repository?.full_name) {
        const mergedRepo = payload.repository.full_name
        void closeCardsForMergedPr({ repo: mergedRepo, prNumber }).then((results) => {
          for (const r of results) {
            console.log(`[github-webhook] ${mergedRepo}#${prNumber} merged → card #${r.objectiveId} ${r.outcome} (${r.reason})`)
          }
        })
      }

      // The dev_item_prs analogue of recordPRTerminalState above
      // (api.md §6.3.1). A closed-but-NOT-merged PR sets 'closed' and ships
      // NOTHING — the shipping decision lives in the merged block below.
      try {
        const repo = payload.repository?.full_name || ''
        if (repo && prNumber > 0) {
          setDevItemPrState(repo, prNumber, pr.merged === true ? 'merged' : 'closed')
        }
      } catch (e) {
        console.warn('[github-webhook] dev_item_prs state update failed:', (e as Error).message)
      }
    }

    if (!(payload.action === 'closed' && pr && pr.merged === true)) {
      return res.status(200).json({ ok: true, ignored: 'pr not merged' })
    }

    const normalized: MergedPRPayload = {
      repo: payload.repository?.full_name || '',
      prNumber: Number(payload.number || 0),
      prUrl: pr.html_url || '',
      mergeCommitSha: pr.merge_commit_sha || null,
      author: pr.user?.login || null,
      mergedAt: pr.merged_at || new Date().toISOString(),
      title: pr.title || '',
      body: prBody,
      labels: (pr.labels || []).map((l) => l?.name || '').filter(Boolean),
    }

    const { entryId, status } = collectFromMergedPR(normalized)

    // obj 901389: remember who pressed merge, for the "merged, waiting for deploy" list.
    if (entryId && pr.merged_by?.login) {
      try {
        getDb().prepare('UPDATE changelog_entries SET merged_by = ? WHERE id = ?').run(String(pr.merged_by.login).slice(0, 100), entryId)
      } catch (e) {
        console.warn('[github-webhook] merged_by stamp failed:', (e as Error).message)
      }
    }

    // ── Universal Development: ship the closing refs + stamp the changelog ──
    // (api.md §6.3). Runs AFTER collectFromMergedPR so the entry row exists and
    // its id can be stamped onto the items. Entirely best-effort: every failure
    // mode below logs and continues, because GitHub must still get its 200.
    try {
      const { refs, linkSource } = resolveRefs()

      // Out-of-order safety (api.md §6.5): if `closed+merged` arrives BEFORE
      // `opened`, this creates the dev_item_prs row directly as 'merged'; a
      // late `synchronize` cannot downgrade it (upsertDevItemPr's state
      // transition is monotonic).
      for (const ref of refs) {
        try {
          const linked = upsertDevItemPr({
            devItemId: ref.id,
            repo: normalized.repo,
            prNumber: normalized.prNumber,
            prUrl: normalized.prUrl || null,
            state: 'merged',
            linkSource,
          })
          if (!linked) {
            console.warn(
              `[github-webhook] unknown ${devRef(ref.id)} on merged ${normalized.repo}#${normalized.prNumber} — skipped`,
            )
          }
        } catch (e) {
          console.warn(`[github-webhook] merged dev_item_prs upsert failed for ${devRef(ref.id)}:`, (e as Error).message)
        }
      }

      // Only `fixes|closes|resolves` ships. `refs|re` links only, and the
      // branch-name fallback is always 'refs' — inferring "close that item"
      // from a filename is too weak a signal to close work.
      const closing = refs
        .filter((r) => r.verb === 'fixes')
        .map((r) => r.id)
        .sort((a, b) => a - b)
      const primary = closing.length ? closing[0] : null

      // Workspace is RESOLVED from the repo, never guessed. A repo with no
      // workspace_repos row leaves workspace NULL: the entry then stays out of
      // every public feed (P4 hard-filters on workspace) — fail closed, never
      // fan out.
      let workspace: string | null = null
      try {
        const resolved = resolveWorkspaceFromRepo(normalized.repo)
        if (resolved) workspace = resolved.workspace
        else {
          console.warn(
            `[github-webhook] no workspace_repos row for ${normalized.repo} — changelog entry ${entryId} left workspace=NULL (stays out of every feed)`,
          )
        }
      } catch (e) {
        console.warn('[github-webhook] workspace resolution failed:', (e as Error).message)
      }

      try {
        const db = getDb()
        // The FK is a single column, so with multiple closing refs the LOWEST
        // id wins and the rest are recorded as internal notes below. COALESCE
        // so a NULL resolution never wipes an existing value.
        const primaryExists =
          primary != null && db.prepare('SELECT 1 FROM dev_items WHERE id = ?').get(primary) !== undefined
        db.prepare(
          `UPDATE changelog_entries
              SET workspace = COALESCE(?, workspace),
                  dev_item_id = COALESCE(?, dev_item_id),
                  updated_at = datetime('now')
            WHERE id = ?`,
        ).run(workspace, primaryExists ? primary : null, entryId)
      } catch (e) {
        console.warn('[github-webhook] changelog workspace/dev_item stamp failed:', (e as Error).message)
      }

      for (const devItemId of closing) {
        try {
          // `closed_at` is the PR's merged_at, NOT now() — a delivery replayed
          // a week later must still date the ship correctly. shipDevItem also
          // back-stamps changelog_entry_id on every shipped ref.
          const shipped = shipDevItem(devItemId, {
            closedAt: pr.merged_at ?? null,
            changelogEntryId: entryId,
          })
          if (!shipped) {
            console.warn(
              `[github-webhook] ${devRef(devItemId)} not shipped (unknown, deleted or already shipped) for ${normalized.repo}#${normalized.prNumber}`,
            )
            continue
          }
          if (primary != null && devItemId !== primary) {
            // The entry's dev_item_id can only hold one id; the co-shipped
            // items get an internal note so the linkage is still discoverable.
            addNote({
              devItemId,
              authorLabel: 'github-webhook',
              body: `Shipped in #${normalized.prNumber} alongside ${devRef(primary)}`,
              visibility: 'internal',
            })
          }
        } catch (e) {
          console.warn(`[github-webhook] ship failed for ${devRef(devItemId)}:`, (e as Error).message)
        }
      }
    } catch (e) {
      console.warn('[github-webhook] dev-item ship/stamp failed:', (e as Error).message)
    }

    // Auto-deploy on merge (obj-1955): a merge to the command-center's OWN main
    // fires a health-gated self-deploy so changes ship in small self-verifying
    // batches instead of piling up behind a manual deploy. DARK behind
    // settings.auto_deploy_enabled — while off, log a dry-run and do nothing.
    // obj 905025: every ending below that does not start the deploy script writes
    // ONE 'skipped' dev_ops_deploys row with the reason, so the app shows why a
    // merge did not go live. Records only: no skip rule changes here.
    let autoDeployEligible = false
    let autoDeployRecorded = false
    const noteSkipped = (reason: string) => {
      if (autoDeployRecorded) return
      autoDeployRecorded = true
      recordAutoDeploySkip(getDb(), { prNumber: normalized.prNumber, toSha: pr.merge_commit_sha || null, reason })
    }
    try {
      const baseRef = pr.base?.ref || null
      if (shouldAutoDeploy({ repo: normalized.repo, baseRef })) {
        autoDeployEligible = true
        if (isAutoDeployEnabled(getDb())) {
          // obj 901389: a merge a bot made under a MERGE grant never deploys itself.
          // It deploys only when an active DEPLOY grant from the same admin covers
          // that bot in that workspace; otherwise the owner deploys. A person's
          // merge and the background auto-merge are unchanged.
          const gate = decideMergeAutoDeploy(getDb(), normalized.repo, normalized.prNumber)
          // Audit N11: a lookup that could forbid the deploy failed → do not deploy.
          let codeHealth: boolean | 'error' = false
          try {
            codeHealth = isCodeHealthPr(getDb(), normalized.repo, normalized.prNumber)
          } catch (e) {
            codeHealth = 'error'
            // Constant format string: request text is only ever an argument (CodeQL js/tainted-format-string).
            console.error('[auto-deploy] code-health lookup failed for %s#%s: %s', normalized.repo, normalized.prNumber, (e as Error).message)
          }
          if (!gate.deploy && gate.reason === 'lookup_error') {
            console.error(
              `[auto-deploy] NOT deployed — ${normalized.repo}#${normalized.prNumber}: ${gate.detail}. ` +
                'An unreadable deploy check fails closed. Merged, not live until a person deploys.',
            )
            noteSkipped(AUTO_DEPLOY_SKIP_REASONS.lookupError(gate.detail))
          } else if (codeHealth === 'error') {
            console.error(
              `[auto-deploy] NOT deployed — ${normalized.repo}#${normalized.prNumber}: could not tell whether it is a code-health PR. ` +
                'An unreadable deploy check fails closed. Merged, not live until a person deploys.',
            )
            noteSkipped(AUTO_DEPLOY_SKIP_REASONS.codeHealthLookupError)
          } else if (!gate.deploy && gate.reason === 'production_issue_fix') {
            // obj 901771: a fix filed from a production signal never auto-deploys.
            console.log(
              `[auto-deploy] SKIPPED — ${normalized.repo}#${normalized.prNumber} fixes production-issue card #${gate.objectiveId}; ` +
                'a fix filed from a production signal never auto-deploys. Merged, not live until a person deploys.',
            )
            noteSkipped(AUTO_DEPLOY_SKIP_REASONS.productionIssue(gate.objectiveId))
          } else if (codeHealth) {
            // obj 901770: a code-health run's merge is never a deploy. The owner deploys.
            console.log(
              `[auto-deploy] SKIPPED — ${normalized.repo}#${normalized.prNumber} is a code-health PR; merged, not live until the owner deploys.`,
            )
            noteSkipped(AUTO_DEPLOY_SKIP_REASONS.codeHealth)
          } else if (!gate.deploy && gate.reason === 'quiet_policy_merge') {
            // obj 904838: a quiet safe-PR merge from the decision gate is PR only.
            console.log(
              `[auto-deploy] SKIPPED — ${normalized.repo}#${normalized.prNumber} was merged quietly by the decision gate (safe PR); PR only, not live until a person deploys.`,
            )
            noteSkipped(AUTO_DEPLOY_SKIP_REASONS.quietMerge)
          } else if (!gate.deploy) {
            console.log(skippedDeployLine(normalized.repo, normalized.prNumber, gate.grantMerge))
            noteSkipped(AUTO_DEPLOY_SKIP_REASONS.grantMerge(gate.grantMerge))
          } else {
            // obj 904895: a merge a person made (the only path that reaches here) now
            // writes a `dev_ops_deploys` row like every other deploy path, so
            // `dev_deploy_status` and the deploy list show it instead of staying on
            // whatever record a different path last wrote.
            const autoDeployReason = gate.reason === 'deploy_grant'
              ? `PR #${normalized.prNumber} merged to ${baseRef} under merge grant #${gate.grantMerge.grantId}; deploy grant #${gate.deployGrantId}`
              : `PR #${normalized.prNumber} merged to ${baseRef}`
            const outcome = triggerAutoDeploy(autoDeployReason, Date.now(), {
              spawnDeploy: recordingSpawnDeploy({
                db: getDb(),
                prNumber: normalized.prNumber,
                toSha: pr.merge_commit_sha || null,
                reason: autoDeployReason,
                // The 'started' row exists (and is set to failed if the start then
                // fails): that row is this merge's record, so no skipped row.
                onRecorded: () => { autoDeployRecorded = true },
              }),
            })
            // obj 905025: script missing, debounced, lock unreadable / not writable,
            // or a start that failed before the record was written.
            const notStarted = autoDeploySkipReason(outcome)
            if (notStarted) noteSkipped(notStarted)
          }
        } else {
          console.log(
            `[auto-deploy] DRY-RUN — WOULD auto-deploy (PR #${normalized.prNumber} → ${baseRef}); enable via settings.auto_deploy_enabled=1`,
          )
          noteSkipped(AUTO_DEPLOY_SKIP_REASONS.switchOff)
        }
      }
    } catch (e) {
      // Fails closed: nothing above deployed before throwing, and nothing deploys now.
      console.error('[auto-deploy] NOT deployed — trigger check failed:', (e as Error).message)
      // Only for a merge to this install's own main (known before the throw), and
      // only when no record was written for it yet.
      if (autoDeployEligible) noteSkipped(AUTO_DEPLOY_SKIP_REASONS.triggerCheckFailed((e as Error).message))
    }

    return res.status(200).json({ ok: true, entryId, status })
  } catch (err) {
    // Webhooks must not retry-storm on our bugs: always 200, log the error.
    console.error('[github-webhook] handler error:', (err as Error).message)
    return res.status(200).json({ ok: false, error: (err as Error).message })
  }
})

export default router
