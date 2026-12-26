# Trust gates and merge on approve (obj 904839)

Decision inbox Phase 3 of 3. Phase 1 decided who owns which call ([Decision owners](Decision-Owners.md)).
Phase 2 settled asks that needed nobody ([Handled without asking](Handled-Without-Asking.md)). Phase 3 lets
each owner stop being asked a kind of question they always answer the same way. That trust can only come from
the owner's own click, and it is taken back automatically.

Both switches are **off by default**. Turn them on at `PUT /api/decisions/trust-gates/switches`
(`{trust_gates: 'on'|'off', approve_merge: 'on'|'off'}`). Only an install admin signed in to the browser can
do this, and every change is a `setting_changes` row. With both off, behaviour is exactly as before.

## Trust gates (`settings.decision_trust_gates_enabled`)

1. **Streaks.** `computeTrustStreaks` (`services/decision-trust-streaks.ts`) reads the answered decisions of the
   last 30 days. It groups them by workspace, the bot that asked, the question's category (`decisionCategory`,
   the digest's rules) and the person who answered. An answer relayed by an API key never counts. A streak
   qualifies when it has **at least 8 answers** and **at least 90 %** of them took the recommendation.
2. **Proposal.** A qualifying streak becomes a `proposed` gate for that one person. Their Needs you page shows
   it under **Stop asking me?**, with **Accept** and **Keep asking me**. Nobody else can see it or accept it:
   another person gets a 404, and a bearer token or API key gets a 403. Nothing ever opens by itself.
3. **Open.** While a gate is open, a new ask in its key (same workspace, bot, category and owner) is settled
   with the recommended option, like a saved answer. It is stored withdrawn and logged in
   `decision_policy_audit` as `trust_gate`, so it shows under Handled without asking with Flag and Undo. The
   owner of the raise is the Phase 1 owner, or else the workspace admin.
4. **Merges.** A `merge_pr` gate settles only a PR that passes the Phase 2 safe-PR check. The PR is then merged
   by the guarded quiet merge, which re-checks CI, conflicts and risky files. It is never deployed.
5. **Auto-tighten.** Any of these closes the gate (`tightened`) and resets the streak:
   - a Flag on one of its answers,
   - an Undo of one of its answers,
   - the owner answering against the recommendation on an ask that still reached them,
   - the owner's own **Ask me again**.

   Only answers given after that moment count towards a new streak. Opening the gate again needs a fresh
   qualifying streak and a new click.

### The floor

These kinds of decision are never counted, proposed or opened:

| Never a gate | Why |
|---|---|
| deploy, money, legal, destructive (kinds) | hard safety floors |
| sign-in (kind) | only the person can sign in |
| deploy, outbound_message (categories) | deploys and sends to outside people |
| access_keys, github_access (categories) | a gate never widens access |

## Merge on approve (`settings.decision_approve_merge_enabled`)

Without this switch, choosing "Merge" on a decision raised from chat says "type merge in chat". With it on,
the server does the merge itself (`services/decision-approve-merge.ts`) when an install or workspace admin
answers in the browser and the card has a PR:

- `precheckGrantMerge` runs first, then `mergeUnderGrant`. That checks the head the review passed, strict CI and
  `CLEAN`, and merges pinned to that head.
- The outcome goes `merging` → `merged` or `merge_refused`. A refusal says why in plain words, for example
  "Nothing was merged: … Nothing was deployed."
- The audit row is `approved_merge`, written before the merge. `isQuietPolicyMerge` sees it, so the merged-PR
  webhook never auto-deploys it.
- An agent key answer, a member who is not an admin, or the switch off leaves today's paths unchanged.

## Code and tests

- Table: `db/schema/decision-trust-gates.ts`.
- Services: `decision-trust-streaks.ts`, `decision-trust-gates.ts`, `decision-approve-merge.ts`.
- Gate step: step 3c of `planRaise` in `decision-raise-policy.ts`.
- Routes: `routes/decision-trust-gate-routes.ts`.
- UI: `components/decisions/TrustProposals.tsx`.
- Tests: `services/decision-trust-gates-904839.test.ts`, `routes/decision-trust-gates-904839.test.ts`, client
  `TrustProposals.test.tsx`.
