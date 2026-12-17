# Shipping pipeline: PR merged, Public repo synced, Live on server

Card #902857 (L-27 B6). A merged pull request used to read as done while the public sync and the deploy were
invisible. Every card with a pull request on this install's own code now shows three steps, and so does its loop.

| Step | Done when | In progress when |
|---|---|---|
| PR merged | GitHub says the pull request is merged | never (it is merged or it is not) |
| Public repo synced | a sync commit on the public repo's `main` was built from a private commit that contains the merge | the change is in the open sync pull request, or the "Gate then sync to public" check on the merged PR is running |
| Live on server | the commit the server runs contains the merge commit | a deploy is running now |

Each step is `done`, `in_progress`, `not_yet` or `unknown` ("Not known"). A step is `unknown` whenever its source
could not be read. "Live on server" is never worked out from the merge, from a deploy record or from a clock.

## Where each step comes from

- **PR merged:** `gh pr view` through the card's own GitHub read (the verification strip's reader). If GitHub cannot
  be read: the stored `objective_prs.state`, with the merge commit from `changelog_entries`, `delivery_loop_merges`
  or the squash subject on `origin/main`.
- **Public repo synced:** the public repo is the one the sync watcher is configured with (`ossSyncPublicRepo` in
  `services/oss-sync-watch/watch.ts`). Each sync commit there carries an `Upstream-Commit:` trailer written by
  `oss-sync.yml`. The server reads the newest commits on public `main` and the head of the open
  `sync/from-upstream` pull request, and asks whether the trailer's commit contains the card's merge commit. Whether
  that pull request is blocked comes from the watcher's `oss_sync_watch_state` row. An install with no public copy
  has no such step.
- **Live on server:** the running commit is `buildCommit()` (the value `/api/health` reports, pinned at boot).
  "Contains" is asked of the private checkout first (`liveContainsCommit` in `services/deploy-waiting.ts`, no fetch;
  a shallow or incomplete checkout answers "cannot tell"), then of GitHub's compare. When the server runs a commit
  of the public repo, that commit's own `Upstream-Commit:` trailer is used. The time, and "a deploy is running",
  come from `dev_ops_deploys` (host watcher and Dev deploys) and `chat_deploys`; those rows only date the step.

It does not read `DRIFT_GUARD`, so an image install answers too (the admin page `GET /api/admin/deploy-status` still
answers `disabled` there; that route is unchanged).

## Where it shows

- Inside the verification strip (`VerificationStrip.tsx` → `ShippingPipeline.tsx`): the board card drawer, the loop
  review panel and the decision pop-up. The steps are always in view; the reason for a step that is not done shows
  with the details.
- The loop page: a **Shipping** section listing each linked card with a merged pull request (at most 12).
- A card or loop with no pull request, a pull request on another repo, or one closed without merging shows nothing.

## Routes

| Route | Who | What |
|---|---|---|
| `GET /api/objectives/:id/verification` | anyone who can read the card (person or agent key, as before) | now also `delivery`: the pipeline or `null` |
| `GET /api/loops/:id/delivery[?refresh=1]` | a person who can see the loop (a loop outside the view is a 404); not on the agent-key surface | the pipelines of the linked cards the viewer can open whose pull request is merged |

Both are read-only. The answer holds step states, times and a reason code from a closed list
(`shared/delivery-status.ts`): no commit id, host path, backup folder, repo name or secret name, so a member sees
exactly what an admin sees. Nothing here merges, syncs, deploys, restarts, fetches or writes a row, and deploy
approval rules are untouched. There is no database migration.

GitHub answers are kept in memory: 60 seconds for an open pull request and the public repo, 10 minutes once
settled, 15 seconds after a failed read. `refresh=1` asks again at most once per 15 seconds.

Code: `services/delivery-status.ts`, `services/loops/delivery.ts`, `shared/delivery-status.ts`. Tests:
`services/delivery-status.test.ts`, `routes/delivery-status-routes.test.ts`, client `ShippingPipeline.test.tsx`.
Evidence: `tests/smoke/shipping-pipeline/`.
