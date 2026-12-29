# Handled without asking (Decision inbox Phase 2/3, obj 904838)

Phase 2 of the decision inbox answers one question before a bot's ask becomes a Needs you item: **does this need anyone at all?**
Phase 1 (`Decision-Owners.md`) decides *who* is asked. Phase 3 will use the flags recorded here to tighten the rules.

Both new steps run inside the raise gate (`planRaise`, `services/decision-raise-policy.ts`), so they apply to every door a bot or worker raises through (`POST /api/decisions`, job dispositions, chat `raise_decision`). A person raising a decision themselves is never filtered. Each step has its own switch, and both are **off by default**.

## The order of the gate

```
merged → remembered → covered_by_context → answered_before →
auto_merge_safe_pr → not_a_person_call → over_cap → raise
```

## 1. `covered_by_context`: the workspace's notes already answer it

Switch: `settings.decision_context_filter_enabled` (`1` on, `shadow`, anything else = off; env `CC_DECISION_CONTEXT_FILTER` wins).

`services/decision-context-filter.ts` looks only inside the ask's OWN workspace:
- the knowledge base keyword index with its hard workspace filter (`searchKnowledgeForWorkspace`, the same wall the spawn prompt uses), and
- the workspace's event-log memory file (`searchMemory` with `restricted: false`). It never opens the restricted file and never another workspace's file.

It uses no model, only a fixed rule. A passage answers THIS question only when it:
1. holds at least 60 % of the question's key words (at least 2),
2. states a decision ("decided", "always", "rule", "we chose", "default" …), and
3. names exactly ONE of the ask's options, and does not name it only to rule it out ("never CSV").

**It never settles:**
- money, legal, deploy, destructive (this covers sends to outside people), sign-in, or an ask that carries a secret form;
- the `deploy` and `outbound_message` categories;
- when two passages name different options, or one passage names several;
- when a saved answer, or a person's own answer to a similar question, picked a different option (what Operator typed wins);
- a direction call (scope, architecture, design, a system tradeoff), unless the source is authoritative: a `decisions/` page, or a decision / rule event in the log.

A settled ask is stored **withdrawn** with the reason and the citation, exactly like the other gated raises. The worker is told the answer and where it came from. The ask gets a card line in `activity_log` and a quiet audit row. No Needs you item and no chat ping are created.

## 2. `auto_merge_safe_pr`: a safe PR is merged quietly

Switch: `settings.decision_auto_merge_safe_enabled` (same values; env `CC_DECISION_AUTO_MERGE_SAFE`).

Operator's Dec 20 principle: Needs you is for real direction calls. "Should we merge PR #12?" on a safe PR is not one. `services/decision-quiet-merge.ts` handles it.

**At raise time** (`quietMergeCandidate`, reads only, no GitHub call), every one of these must hold:
- the question is a plain merge ask, not "merge without a verified review";
- the ask names no money, legal, deploy, destructive, sign-in or direction call;
- the card is in review with a PR: not reserved (645 …), not a Strategy, not a project, not on the money path, not a production-issue fix;
- the AI review passed and recorded the commit it read.

**At merge time** (`runQuietMerge`):
- no migration, schema, rebuild (Dockerfile, compose, package / lock files), workflow (`.github/`), install or CODEOWNERS file in the PR;
- then `mergeUnderGrant`, the guarded merge every bot merge already uses: the PR is open, has no hold label, the pass is for the current head, strict CI is green, the state is CLEAN only, and the squash is pinned to the checked head. It never uses `--admin`.

**If any check fails**, the same ask is raised to a person as a normal open decision, with the reason added to its context. The audit row then says `escalated`.

When the switch is on, a merge ask that fails the raise-time checks also reaches a person. Before Phase 2 it was defaulted as "not a person's call".

**A quiet merge is PR only.** It writes the audit row (`outcome = merging`) before the merge. The merged-PR webhook reads that row (`isQuietPolicyMerge` in `merge-deploy-gate.ts`, reason `quiet_policy_merge`) and does not auto-deploy. A person deploys.

## Operator's principle A, with a switch on

Asks about scoping, architecture, design or a system tradeoff count as `direction` and reach a person; they are not defaulted. With both switches off, the gate works exactly as before.

## Shadow mode

`shadow` settles nothing and merges nothing. The ask goes on exactly as it does today. One audit row (`mode = shadow`, outcome `would_settle` / `would_merge`) records what would have happened. In shadow, the live merge checks (CI, mergeability, files) are not run.

## The audit table and the list

Table `decision_policy_audit` (`db/schema/decision-policy-audit.ts`). It is additive: one new table, no foreign keys, no change to an existing table.

Columns: `id`, `ts`, `workspace`, `decision_id`, `objective_id`, `loop_id`, `agent_slug`, `action`, `mode`, `kind`, `category`, `owner_user_id` (the Phase 1 owner when routing is on), `question`, `citation`, `text`, `outcome`, `repo`, `pr_number`, `flagged_by`, `flagged_at`, `reverted_at`, `reverted_by`, `reopened_decision_id`.

Routes (`routes/decision-policy-audit-routes.ts`). All need a person signed in to the web app; an agent key, a bearer token or a card session is refused (403).

| Route | Who | What |
|---|---|---|
| `GET /api/decisions/policy-audit?workspace=&mode=&before=` | any person | rows in the viewer's own workspaces (install admin: all); another workspace = 403 |
| `POST /api/decisions/policy-audit/:id/flag` | row owner, workspace admin, install admin | sets `flagged_by` / `flagged_at` |
| `POST /api/decisions/policy-audit/:id/undo` | same | raises a context settle again as a real open decision; sets `reverted_at` and `reopened_decision_id`. A merged PR (`merged_cannot_undo`) and a shadow row cannot be undone; flag them instead. |
| `PUT /api/decisions/policy-audit/switches` | install admin | `{context_filter?, auto_merge_safe?}`: `off` / `shadow` / `on`; each change is a `setting_changes` row |

UI: Needs you → **Handled without asking** (`client/.../decisions/HandledWithoutAsking.tsx`). It shows the question, what happened, the quoted citation, a card link, and Flag / Undo. It is hidden when there are no rows.

## Tests

- `server/src/services/decision-policy-904838.test.ts`: settle, floors, conflicts, no citation, direction, shadow, switch off, the workspace wall with a real knowledge base, each quiet-merge precondition, live refusals, risky files, the deploy skip, and the table.
- `server/src/routes/decision-policy-audit.test.ts`: scope, flag, undo and switches.
- `client/.../decisions/HandledWithoutAsking.test.tsx`.
