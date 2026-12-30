// Shared "finish a merged PR" logic (obj 905104, L-57).
//
// Extracted out of routes/github-webhook.ts so the SAME dev-item-shipping and
// auto-deploy decision code runs from two places:
//   1. The merged-PR webhook path (routes/github-webhook.ts), deferred to AFTER
//      the response is sent to GitHub, so the auto-deploy block's git/fs/spawn
//      work can never make GitHub's 10s delivery timeout a race.
//   2. The missed-merge catch-up (services/merged-pr-catchup.ts), which runs the
//      exact same dev-item ship + auto-deploy DECISION for a merge whose webhook
//      delivery GitHub gave up on — except auto-deploy is forced to skip: a
//      caught-up merge must never start a deploy.
//
// Nothing here changes WHICH merges deploy; it is the same logic, same tests'
// assertions, just callable from two call sites instead of inlined once.
import type { Database } from 'better-sqlite3'
import { getDb } from '../db/index.js'
import {
  parseDevRefs,
  resolveDevItemsFromBranch,
  resolveWorkspaceFromRepo,
  upsertDevItemPr,
  shipDevItem,
  addNote,
  devRef,
  type DevRef,
} from './dev-items.js'
import {
  isAutoDeployEnabled,
  shouldAutoDeploy,
  selfRepo,
  selfRepoMismatch,
  triggerAutoDeploy,
  recordingSpawnDeploy,
  recordAutoDeploySkip,
  autoDeploySkipReason,
  AUTO_DEPLOY_SKIP_REASONS,
  AUTO_DEPLOY_BOT_SLUG,
} from './auto-deploy.js'
import { decideMergeAutoDeploy, skippedDeployLine } from './merge-deploy-gate.js'
import { isCodeHealthPr } from './code-health.js'
import type { MergedPRPayload } from './changelog.js'
import { ownCheckoutOriginRepo } from '../lib/own-code-checkout.js'

/**
 * Is `repo` the repo the server's own checkout was cloned from (obj 905279)?
 * Case-insensitive (the helper returns a lower-case slug). Used ONLY to decide
 * whether an ignored merge to main writes a 'skipped' record; it never makes a
 * merge deploy.
 */
export function isOwnCheckoutRepo(repo: string | null | undefined): boolean {
  const own = ownCheckoutOriginRepo()
  return !!own && String(repo ?? '').trim().toLowerCase() === own
}

/**
 * Resolve the `DEV-<id>` refs a merged PR carries. Explicit body refs ALWAYS
 * win; the branch-name fallback runs only when the body carried none
 * (api.md §6.4). Never throws: a malformed body or an unreadable DB degrades
 * to "no refs".
 */
function resolveMergedPrRefs(prBody: string, headRef: string | null | undefined): { refs: DevRef[]; linkSource: 'pr_body' | 'manual' } {
  try {
    const bodyRefs = parseDevRefs(prBody)
    if (bodyRefs.length) return { refs: bodyRefs, linkSource: 'pr_body' }
    return { refs: resolveDevItemsFromBranch(headRef), linkSource: 'manual' }
  } catch (e) {
    console.warn('[github-webhook] DEV-ref parse failed:', (e as Error).message)
    return { refs: [], linkSource: 'pr_body' }
  }
}

export interface ShipDevItemsInput {
  normalized: MergedPRPayload
  prBody: string
  headRef: string | null | undefined
  entryId: number
  mergedAt: string | null | undefined
}

/**
 * Ship the closing refs + stamp the changelog (api.md §6.3). Entirely
 * best-effort: every failure mode logs and continues, matching the original
 * inline block in routes/github-webhook.ts (unchanged behaviour).
 */
export function shipDevItemsForMergedPr(input: ShipDevItemsInput): void {
  const { normalized, prBody, headRef, entryId, mergedAt } = input
  const db = getDb()
  try {
    const { refs, linkSource } = resolveMergedPrRefs(prBody, headRef)

    // Out-of-order safety (api.md §6.5): if `closed+merged` arrives BEFORE
    // `opened`, this creates the dev_item_prs row directly as 'merged'; a late
    // `synchronize` cannot downgrade it (upsertDevItemPr's state transition is
    // monotonic).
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
    // branch-name fallback is always 'refs' — inferring "close that item" from
    // a filename is too weak a signal to close work.
    const closing = refs.filter((r) => r.verb === 'fixes').map((r) => r.id).sort((a, b) => a - b)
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
      // The FK is a single column, so with multiple closing refs the LOWEST id
      // wins and the rest are recorded as internal notes below. COALESCE so a
      // NULL resolution never wipes an existing value.
      const primaryExists = primary != null && db.prepare('SELECT 1 FROM dev_items WHERE id = ?').get(primary) !== undefined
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
        // `closed_at` is the PR's merged_at, NOT now() — a delivery replayed a
        // week later (or caught up by the missed-merge sweep) must still date
        // the ship correctly. shipDevItem also back-stamps changelog_entry_id
        // on every shipped ref.
        const shipped = shipDevItem(devItemId, { closedAt: mergedAt ?? null, changelogEntryId: entryId })
        if (!shipped) {
          console.warn(
            `[github-webhook] ${devRef(devItemId)} not shipped (unknown, deleted or already shipped) for ${normalized.repo}#${normalized.prNumber}`,
          )
          continue
        }
        if (primary != null && devItemId !== primary) {
          // The entry's dev_item_id can only hold one id; the co-shipped items
          // get an internal note so the linkage is still discoverable.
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
}

/**
 * The substring every missed-merge catch-up skip reason carries (obj 905104).
 * `catchupAlreadyRecorded` greps for it so a late REAL delivery for a merge the
 * catch-up already recorded never writes a second row — the one thing it does
 * NOT reuse `recordAutoDeploySkip`'s own same-row dedup for, since the normal
 * path's reason text differs from the catch-up's.
 */
export const CATCHUP_SKIP_REASON_MARKER = 'merge event from GitHub for this PR was missed'

function catchupAlreadyRecorded(db: Database, toSha: string | null): boolean {
  if (!toSha) return false
  const row = db
    .prepare("SELECT 1 FROM dev_ops_deploys WHERE bot_slug = ? AND to_sha = ? AND detail LIKE ? LIMIT 1")
    .get(AUTO_DEPLOY_BOT_SLUG, toSha, `%${CATCHUP_SKIP_REASON_MARKER}%`)
  return row !== undefined
}

export interface RunAutoDeployForMergedPrInput {
  repo: string
  prNumber: number
  baseRef: string | null | undefined
  mergeCommitSha: string | null
  /**
   * Set only by the missed-merge catch-up (services/merged-pr-catchup.ts): the
   * auto-deploy decision is NEVER consulted — no gate, no `isAutoDeployEnabled`
   * check, no `triggerAutoDeploy` call — it unconditionally writes ONE
   * 'skipped' record with this reason. A caught-up merge must never deploy.
   */
  forceSkipReason?: string
}

/**
 * The auto-deploy decision for one merged PR on the install's own `main` (obj
 * 1955 / 904895 / 905025 / 901389 / 901771 / 904838). Identical decision logic
 * to the original inline block in routes/github-webhook.ts — moved here only
 * so routes/github-webhook.ts (deferred past the webhook's response) and
 * services/merged-pr-catchup.ts (the missed-merge sweep) can both call it.
 * Never throws.
 */
export function runAutoDeployForMergedPr(input: RunAutoDeployForMergedPrInput): void {
  const { repo, prNumber, baseRef, mergeCommitSha, forceSkipReason } = input
  const db = getDb()
  let autoDeployEligible = false
  let autoDeployRecorded = false
  const noteSkipped = (reason: string) => {
    if (autoDeployRecorded) return
    autoDeployRecorded = true
    recordAutoDeploySkip(db, { prNumber, toSha: mergeCommitSha, reason })
  }
  // A merge to `main` that is ignored because of the repo name. Never a deploy.
  // Constant format strings: webhook text is only ever an argument.
  const noteIgnoredMainMerge = () => {
    if (baseRef !== 'main') return
    const self = selfRepo()
    const mismatch = selfRepoMismatch(repo, self)
    if (mismatch == null) return
    const commit = mergeCommitSha ? mergeCommitSha.slice(0, 40) : 'unknown commit'
    if (mismatch === 'self-repo-unknown') {
      console.warn(
        '[auto-deploy] SKIPPED — %s#%s (merge commit %s): this install does not know its own repo ' +
          '(install_harness_repo / HARNESS_REPO not set). A skipped deploy record is written; nothing was deployed.',
        repo || '(no repo in the event)', prNumber, commit,
      )
      noteSkipped(AUTO_DEPLOY_SKIP_REASONS.selfRepoUnknown(repo || '(no repo in the event)'))
    } else if (mismatch === 'near-miss') {
      console.warn(
        '[auto-deploy] SKIPPED — %s#%s (merge commit %s): the repo name differs from this install\'s own repo "%s" ' +
          'only by letter case or spaces. A skipped deploy record is written; nothing was deployed.',
        repo, prNumber, commit, self,
      )
      noteSkipped(AUTO_DEPLOY_SKIP_REASONS.selfRepoNearMiss(repo, self))
    } else if (isOwnCheckoutRepo(repo)) {
      // obj 905279 (L-57): the deploy setting names another repo (the live install
      // holds the shipped placeholder), but this merge IS in the repo the server
      // runs from. It still never deploys; the record says why.
      console.warn(
        '[auto-deploy] SKIPPED — %s#%s (merge commit %s): this is the repo the server runs from, but this install\'s own repo ' +
          'is set to "%s" (install_harness_repo / HARNESS_REPO). A skipped deploy record is written; nothing was deployed.',
        repo, prNumber, commit, self,
      )
      noteSkipped(AUTO_DEPLOY_SKIP_REASONS.selfRepoSettingMismatch(repo, self))
    } else {
      // Plainly another repo: one line, no record (the deploy list is for this install's own merges).
      console.log('[auto-deploy] ignored — %s#%s (merge commit %s) is not this install\'s own repo "%s"; no deploy record.', repo, prNumber, commit, self)
    }
  }
  try {
    if (!shouldAutoDeploy({ repo, baseRef })) {
      // obj 905168 (L-57): this used to return with no record and no log line.
      // `shouldAutoDeploy` already said no and nothing below can start a
      // deploy — this only says WHY a merge to main was ignored.
      noteIgnoredMainMerge()
      return
    }
    autoDeployEligible = true

    if (forceSkipReason != null) {
      // Missed-merge catch-up: never starts a deploy, never consults the gate
      // or the on/off switch — the merge may be long past its normal 180s
      // auto-deploy debounce window by the time it is caught.
      console.log(`[auto-deploy] SKIPPED (catch-up) — ${repo}#${prNumber}: ${forceSkipReason}`)
      noteSkipped(forceSkipReason)
      return
    }

    // obj 905104: the missed-merge catch-up may already have recorded this
    // exact merge commit before GitHub's real (late) delivery finally arrives
    // — a restart can empty the in-process delivery-id dedupe, so that late
    // delivery is not always caught as a plain duplicate. One record per
    // merge: nothing more is written here for a commit the catch-up already
    // handled.
    if (catchupAlreadyRecorded(db, mergeCommitSha)) {
      console.log(
        `[auto-deploy] ${repo}#${prNumber}: already recorded by the missed-merge catch-up for ` +
          `${mergeCommitSha ? mergeCommitSha.slice(0, 12) : 'this commit'} — nothing more to do`,
      )
      return
    }

    if (isAutoDeployEnabled(db)) {
      // obj 901389: a merge a bot made under a MERGE grant never deploys
      // itself. It deploys only when an active DEPLOY grant from the same
      // admin covers that bot in that workspace; otherwise the owner deploys.
      // A person's merge and the background auto-merge are unchanged.
      const gate = decideMergeAutoDeploy(db, repo, prNumber)
      // Audit N11: a lookup that could forbid the deploy failed → do not deploy.
      let codeHealth: boolean | 'error' = false
      try {
        codeHealth = isCodeHealthPr(db, repo, prNumber)
      } catch (e) {
        codeHealth = 'error'
        // Constant format string: request text is only ever an argument (CodeQL js/tainted-format-string).
        console.error('[auto-deploy] code-health lookup failed for %s#%s: %s', repo, prNumber, (e as Error).message)
      }
      if (!gate.deploy && gate.reason === 'lookup_error') {
        console.error(
          `[auto-deploy] NOT deployed — ${repo}#${prNumber}: ${gate.detail}. ` +
            'An unreadable deploy check fails closed. Merged, not live until a person deploys.',
        )
        noteSkipped(AUTO_DEPLOY_SKIP_REASONS.lookupError(gate.detail))
      } else if (codeHealth === 'error') {
        console.error(
          `[auto-deploy] NOT deployed — ${repo}#${prNumber}: could not tell whether it is a code-health PR. ` +
            'An unreadable deploy check fails closed. Merged, not live until a person deploys.',
        )
        noteSkipped(AUTO_DEPLOY_SKIP_REASONS.codeHealthLookupError)
      } else if (!gate.deploy && gate.reason === 'production_issue_fix') {
        // obj 901771: a fix filed from a production signal never auto-deploys.
        console.log(
          `[auto-deploy] SKIPPED — ${repo}#${prNumber} fixes production-issue card #${gate.objectiveId}; ` +
            'a fix filed from a production signal never auto-deploys. Merged, not live until a person deploys.',
        )
        noteSkipped(AUTO_DEPLOY_SKIP_REASONS.productionIssue(gate.objectiveId))
      } else if (codeHealth) {
        // obj 901770: a code-health run's merge is never a deploy. The owner deploys.
        console.log(
          `[auto-deploy] SKIPPED — ${repo}#${prNumber} is a code-health PR; merged, not live until the owner deploys.`,
        )
        noteSkipped(AUTO_DEPLOY_SKIP_REASONS.codeHealth)
      } else if (!gate.deploy && gate.reason === 'quiet_policy_merge') {
        // obj 904838: a quiet safe-PR merge from the decision gate is PR only.
        console.log(
          `[auto-deploy] SKIPPED — ${repo}#${prNumber} was merged quietly by the decision gate (safe PR); PR only, not live until a person deploys.`,
        )
        noteSkipped(AUTO_DEPLOY_SKIP_REASONS.quietMerge)
      } else if (!gate.deploy) {
        console.log(skippedDeployLine(repo, prNumber, gate.grantMerge))
        noteSkipped(AUTO_DEPLOY_SKIP_REASONS.grantMerge(gate.grantMerge))
      } else {
        // obj 904895: a merge a person made (the only path that reaches here)
        // now writes a `dev_ops_deploys` row like every other deploy path, so
        // `dev_deploy_status` and the deploy list show it instead of staying
        // on whatever record a different path last wrote.
        const autoDeployReason = gate.reason === 'deploy_grant'
          ? `PR #${prNumber} merged to ${baseRef} under merge grant #${gate.grantMerge.grantId}; deploy grant #${gate.deployGrantId}`
          : `PR #${prNumber} merged to ${baseRef}`
        const outcome = triggerAutoDeploy(autoDeployReason, Date.now(), {
          spawnDeploy: recordingSpawnDeploy({
            db,
            prNumber,
            toSha: mergeCommitSha,
            reason: autoDeployReason,
            // The 'started' row exists (and is set to failed if the start then
            // fails): that row is this merge's record, so no skipped row.
            onRecorded: () => { autoDeployRecorded = true },
          }),
        })
        // obj 905025: script missing, debounced, lock unreadable / not
        // writable, or a start that failed before the record was written.
        const notStarted = autoDeploySkipReason(outcome)
        if (notStarted) noteSkipped(notStarted)
      }
    } else {
      console.log(
        `[auto-deploy] DRY-RUN — WOULD auto-deploy (PR #${prNumber} → ${baseRef}); enable via settings.auto_deploy_enabled=1`,
      )
      noteSkipped(AUTO_DEPLOY_SKIP_REASONS.switchOff)
    }
  } catch (e) {
    // Fails closed: nothing above deployed before throwing, and nothing
    // deploys now.
    console.error('[auto-deploy] NOT deployed — trigger check failed:', (e as Error).message)
    // Only for a merge to this install's own main (known before the throw),
    // and only when no record was written for it yet.
    if (autoDeployEligible) noteSkipped(AUTO_DEPLOY_SKIP_REASONS.triggerCheckFailed((e as Error).message))
  }
}
