# Runtime waiting states: waiting is not review (obj 902850, L-27 B3)

A card that is only waiting on the system used to be parked in `review`, so it showed up in Ready for review
or Needs you although nobody had anything to check. Now the wait is worked out when the card is read. Nothing
new is stored: no column, no new status, and `review` / `working` / `done` mean what they meant before.

## The four states

| State | Shown as | When | Lane on the Board |
|---|---|---|---|
| `waiting_for_seat` | Waiting for seat | the card is in the seat queue: every account of an engine it can run on is busy or at its limit | Working |
| `retrying` | Retrying | the AI service was overloaded (529 / 5xx) and the same session is retried after a short wait | Working |
| `blocked` | Blocked | the server disk is full and the card is on the "restart when space is back" list | Working |
| `queued` | Queued | the card has not started (status `queue`) | Planning (unchanged) |

Each state carries a one-sentence reason. The Board chip, the card drawer and the loop page show the words and
the reason. A real ask of a person (a decision, a blocker, a secret, a failed review) always wins and shows
Needs you.

## Before and after

| Situation | Stored status before | Shown before | Stored status now | Shown now |
|---|---|---|---|---|
| A message arrives for a working card and every seat is busy | `review` | Ready for review / Needs you | `working` | Working, "Waiting for seat" |
| Usage limit, every seat limited | `review` | Ready for review / Needs you | `review` (unchanged) | Working, "Waiting for seat" |
| AI service overloaded, retry counting down | `working` or `review` | Working or Ready for review | unchanged | Working, "Retrying" |
| Disk full, card parked for a restart | `review` | Ready for review / Needs you | `review` (unchanged) | Working, "Blocked" |
| Not started | `queue` | Queued | `queue` | Queued, with the reason when there is one |

## How it works

- `runtimeWaitFor` (`app/server/src/services/runtime-wait.ts`, contract `app/shared/runtime-wait.ts`) builds
  `runtime_wait {state, reason, since?}` from facts other modules already hold. Each owner registers a reader
  with `registerRuntimeWaitSource`: the account router (seat queue), session auto-resume (overload retry) and
  host disk cleanup (disk waiting list).
- It is attached in `mapObjective`, on every `objective_updated` broadcast (`withRuntimeWait` in `ws/index.ts`)
  and on loop cards.
- `boardLaneOf` (`app/client/src/lib/boardColumns.ts`) puts a system wait in Working, never Ready for review.
- `recoverSeatBusyFollowUp` only parks the message. The card stays `working`; when a seat frees up,
  `resumeSeatWaitingCard` (`services/seat-wait.ts`) resumes the same session with the parked messages.
- The seat queue drain is engine-aware (`planQueueDrain` in `account-router.ts`): a card is released only when
  an engine it can run on has a free seat, one seat per release. A card whose engine has none keeps its place.
- Overload retry now works on every engine (same session, at most 4 tries, never another engine).
- The turn cap auto-continue covers Claude and Grok (obj 902852): both get `--max-turns` from our spawn command, and
  both can resume the same session. Codex has no turn cap, so it never stops this way. Gemini's CLI has no turn cap
  either; when it stops at its per-run time limit the card says "Stopped: reached the time limit for one run on
  this AI engine. It cannot carry on by itself here. Send a message to continue." Nothing restarts it by itself.

## Review dead ends

Closed in obj 902852. See [Review-Dead-Ends.md](./Review-Dead-Ends.md).

**Rule for new code:** a new place that parks a card for a system reason registers a source here. It never moves
the card to `review`.
