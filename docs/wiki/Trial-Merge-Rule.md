# Trial merge rule

A bot may merge the pull request of a card it owns without asking, when an admin has switched the rule on for that
workspace. Owner decision #2230 (2026-12-26), repo scope decision #2233. Card #905106.

## Where the switch is

**Settings → Full Auto → Trial merge rule.** One switch per workspace, for `operationkit` and `your-org` only.

- Off by default. Nothing in the code or a migration switches it on.
- Only an admin signed in to the app in the browser can switch it on, renew it or edit the repo list
  (`PUT /api/admin/trial-merge-rule/:workspace`). An agent key, a bearer token or a card session is refused.
- Switching it on starts a **14-day trial**. The row carries who switched it on, why (decision #2230) and the end
  date. After the end date nothing merges under the rule until an admin switches it on again (**Renew**).
- Switching it on merges nothing by itself. A merge happens only when a bot asks for its own card's PR.

## What the server checks, at merge time

All of these must hold, or nothing is merged and the card says which one failed:

1. The card is owned by the bot asking (`cardOwnerBot`), in a workspace whose switch is on and inside its 14 days.
2. The AI review verdict is `pass`, for the PR's current head commit.
3. CI is strictly green on a read taken just before the merge. Zero checks, pending or unreadable is not green. The
   time of that read is written on the card.
4. The PR is open, `CLEAN` and merged pinned to the commit that was checked (`--match-head-commit`).
5. The PR changes no database migration or schema file, nothing under `.github/`, and no protected file (rebuild,
   install and dependency-manifest files, CODEOWNERS, CodeQL and branch-protection files, site deploy config,
   `mobile/`).
6. The card has no merge hold, the PR has no hold label, and it is not a reserved PR (645) or a production-issue fix.
7. A merge to that repo does not deploy production (see below).

The merge itself is `mergeUnderGrant` (the grant-approved merge path), unchanged. The rule adds checks in front of it;
it is not a second merge policy. It never reads or writes `auto_merge_enabled`, never creates or uses an approval
grant, and never starts a deploy.

## Which repos it covers

The server has no data saying whether a merge to a repo deploys production. So the rule covers only:

- **This install's own code repo.** A merge there reaches production only through the server's own deploy, and the
  merged-PR webhook does not auto-deploy a merge made under the rule. A PR that touches `mobile/` is left out (a push
  to main there publishes a TestFlight build by itself).
- **Repos on the admin's list** for that workspace: "Repos where a merge does not deploy", on the same settings
  panel. It is empty at first. Add a repo only when you know a merge to its main branch publishes nothing.

Every other repo is left out: its merges are asked exactly as before.

## How a bot uses it

- In chat (or a card wake with chat tools): `merge_approved_pr {id}`. With the rule on, the tool is offered without a
  merge grant.
- A worker or bot that raises "merge this PR?" as a decision: the raise gate settles it as `trial_merge_rule` and the
  server merges. Nobody is asked. A PR the rule does not cover is asked as before, and the card gets one line naming
  the condition.

## What is written

- One card line per merge: the PR, the commit, the time of the CI read, "merged under the trial rule".
- One `decision_policy_audit` row per attempt (action `trial_merge_rule`; outcome `merged`, `refused` or `waiting`),
  shown in Needs you → Handled without asking and on the settings panel.
- Every switch and list change is a `setting_changes` row.

## What stays with the owner

Deploys, money, sending messages to people, secrets and keys, legal, direction, and any merge that deploys
production.

Code: `app/server/src/services/trial-merge-rule.ts`, `routes/admin-trial-merge-rule.ts`. Tests:
`services/trial-merge-rule.test.ts`, `services/agent-chat/grant-merge-tool.trial-rule.test.ts`.
