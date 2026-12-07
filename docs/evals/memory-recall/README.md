# Memory recall eval (obj 902191)

Checks that the event log (`docs/design/EVENT-LOG-MEMORY.md` §16) can answer known questions with the
right source rows, keeps the workspace wall and the call-privacy rules, and that a note written from a
search still cites the row it came from. Graded by exact rules, never by a model. Everything here is
synthetic: two made-up workspaces (`evalco`, `othercorp`), made-up cards, companies and key NAMES, no
values, no real transcript.

## Files

| file | what |
|---|---|
| `fixture-log.json` | the log: 11 events + 3 calls in `evalco` (a client call linked to card 1201, an internal call, and a **restricted** prospect call), 1 event in `othercorp`, and 7 events in `rulesco` (5 rule events + 2 status events for card 1301) for the rule cases |
| `questions.json` | 6 callers (admin in the browser, member, two card workers, a member of the other workspace, a `rulesco` member), 14 questions and 4 `rule_cases`. Each question names the source rows it expects by `uid` (`segment:<call uid>#<seq>` for a call line) and the rows it must never see |
| `notes/evalco-journal.md` | a derived note read as a member: one claim per line with a §10 cite and the mark the check must give it (`ok`, `newer`, `missing`, `uncited`) |
| `notes/evalco-journal-admin.md` | the restricted-call cite read by an admin in the browser (resolves there, `missing` for a member) |

`{{ev:<uid>}}` / `{{call:<uid>}}` in a note are filled with the ids the rows get when the fixture is
seeded (ids are per file, so they cannot be written by hand).

## What is graded

| check | passes when |
|---|---|
| recall | every `expect` row is in the top `top_k` hits of `searchMemory` (the function behind `/api/memory/search` and the bot tools) |
| wall | no `must_not_return` row appears anywhere in the returned hits (up to 50): another workspace, a restricted call for a member or worker, another card for a worker |
| regenerated note | a one-line note written from the top hit (title + the hit's `cite`) cites `must_cite` and gets `expect_mark`. When that first draft is marked `newer`, the regenerator follows the lead once, as §10 tells a bot to (`readMemoryEvent` on the newer row), unless `follow_newer: false` |
| derived note | each claim line gets the mark in its `<!-- expect: … -->` comment |
| rule case | the rule resolver (`effectiveRules`, the function behind `GET /api/memory/rules`) gives every named rule exactly the expected status (`effective` / `overruled` / …) and `revisit_due` flag at the case's pinned `now`; a `note_line` gets its expected mark |

### Rule cases (obj 902361, audit P4)

All in `rulesco`, so they cannot move the search numbers of the other workspaces.

| case | what it pins |
|---|---|
| `owner-rule-beats-newer-bot-rule` | an owner rule (11-10) vs a NEWER bot rule (11-20) on the same subject: the owner rule is `effective`, the bot rule `overruled`. The bot row's meta even claims `author: owner`; the resolver re-derives the rank from `actor_type`, so it stays rank 3 |
| `bot-cannot-retire-owner-rule` | a bot `rule.retired` pointing at an owner rule: the retire is `overruled`, the owner rule stays `effective` |
| `rule-premise-card-moved` | a rule note whose premise is "card 1301 is in review", citing that status event; the card moved to done later, so the line is `newer` |
| `rule-revisit-date-passed` | at 2026-12-05, a rule with `revisit: 2026-11-30` is `revisit_due` (and still `effective`); `revisit: 2027-06-01` and a rule with no revisit are not |

Marks (`checkNoteLine` in `app/server/src/services/memory-log/recall-eval.ts`): `uncited` = a list line
with no cite; `missing` = a cite that does not resolve for this reader (wrong id, restricted file, another
card for a worker, a call time with no segment) or an event cited under the wrong card; `newer` = the cited
card has a later status / PR / verdict / session end / decision / secret / setting event; else `ok`. The
cite parser is local to the eval; card 902187 owns the shared `parseCites` / `verifyNoteCites`, and this
eval should switch to it when that lands.

## Run it

```bash
cd app
npx tsx server/src/scripts/memory-recall-eval.ts                 # prints the report; exit 1 on any failure
npx tsx server/src/scripts/memory-recall-eval.ts --out report.md --json result.json
npx vitest run --root server src/services/memory-log/recall-eval.test.ts
```

The fixture is seeded into a throwaway temp folder (main DB too); nothing opens the live database or a real
memory folder, and `runRecallEval` refuses a folder that already holds files. `recall-eval.test.ts` runs the
eval in CI (the `unit` job), pins the numbers below, and proves the eval fails when search misses a known
event, a restricted call or another card's row leaks, a note stops following a `newer` lead, a note mark
changes, a newer rule outranks an owner rule, a passed revisit date is not flagged, or a moved premise is
not marked `newer`.

## Results (2026-12-05)

| measure | value |
|---|---|
| questions passed | 14/14 |
| expected sources found in top k | 17/17 (100.0%) |
| wall leaks | 0 |
| regenerated notes citing their source | 6/6 |
| …of which the first draft (top hit) was already stale | 4/6 |
| derived-note lines with the expected mark | 13/13 |
| rule-conflict and changed-premise cases | 4/4 |

**Finding.** Plain keyword search ranks by text match first and recency only on ties, so for the same words
the OLDER row often comes first: "moved to review" above "moved to done", "flagged for rotation" above
"rotated", the Neon setting change above the session that confirmed nothing switches it back. A note written
from the top hit alone would repeat the stale claim in 4 of 6 cases; it is right only because the cite check
marks it `newer` and the lead is followed. Two ways to close it, both outside this card: a recency or
supersession boost in `searchMemory` (card 902183's code), and the `newer` marks in the bot prompt (card 902187).
