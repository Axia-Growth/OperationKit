# A parked AI review always has a next step

Card #902852 (loop L-27, audit row B3, parts 3 and 4). Before this, three kinds of card could sit in review with no
way forward. None of the fixes passes a card: each one starts a real reviewer, or names who acts next.

## What a person sees

| Case | Before | Now |
|---|---|---|
| The AI review failed, a later review said pass but only checked part of the work | Parked as failed. Asking for another review was refused because the pull request had not changed | One full new review starts by itself. If that one is partial too, the card is parked as failed with "Next step: ask for a new AI review of this card, or send it back to the worker", and the review can be asked for |
| The AI review could not run its checks, twice, and the card has an owner agent | The owner agent was asked to check it. It could not ask for another review of the same commit | Same owner agent, and it may ask for another review of the same commit (two per card) |
| The AI review could not run its checks, twice, and the card has no owner agent | Unassigned and hidden from Needs you. Nobody was told | It is yours: it shows in Needs you with the reason, and you can ask for another review |
| A card with no pull request | "It has no pull request linked": no review could be asked for | A review can be asked for. A failed or blocked one can be reviewed again. A pass is never reviewed again |

On a card, the loop review panel, and a decision, open **Show details** on the verification strip. When a review
can be asked for, the AI review part has **Ask for another AI review** (or **Ask for an AI review** when there was
none). It starts a reviewer. The verdict lands on the card. Nothing passes until then.

## The rules

- A failed review still blocks every merge. A pass counts only when it marks every failed point PASS
  (`decidePassOverFail`). The held review now keeps the unchecked points as failed (`carryUncheckedFails`), so a
  second partial pass cannot replace the fail either.
- The automatic full re-review after a partial pass runs once (`retryPartialPassReview`). Its own result is never
  retried.
- Same commit: only these may be reviewed again (`recheckKindFor`, `services/ai-review-backfill.ts`): a fail kept
  over a partial pass, a review that could not run its checks, and a failed or blocked card with no pull request.
  An ordinary fail on the same commit is still refused (`same_head`): the work has to change first.
- An agent or an agent key gets two such repeat reviews per card (`RECHECK_REQUEST_CAP`, code `recheck_cap`). A
  person is not capped.
- No new card status and no database change. A card with no owner agent whose review could not run is stored as
  an ordinary `blocked` verdict, which is already a person's.

## Turn cap on other AI engines

The turn cap auto-continue now covers Claude and Grok (`TURN_CAP_ENGINES`, `services/session-auto-resume.ts`).
Codex has no turn cap. Gemini has no turn cap; its per-run time limit is shown on the card as a plain reason and is
not continued automatically. See [Runtime-Waiting-States.md](./Runtime-Waiting-States.md).

## Tests

`partial-pass-over-fail.integration.test.ts`, `reviewer-unverifiable.integration.test.ts`,
`verdict-stickiness.test.ts`, `routes/internal-ai-review.test.ts`, `routes/objectives-verification.test.ts`,
`agent-chat/full-access-request-review.test.ts`, `turn-cap-engines.test.ts`, `session-auto-resume.engines.test.ts`,
`session-end-reason.test.ts`, client `VerificationStrip.test.tsx`.
