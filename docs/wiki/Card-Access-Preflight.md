# Card access preflight — one decision per gap, never per card (obj 902836)

## What it does

Before a card session starts, the server checks the access the card needs. A card
that is missing something stays **queued** instead of starting and failing later,
and the owner is asked **once per gap per workspace**, not once per card.

| Item | When it is checked | Counts as in place |
|---|---|---|
| GitHub | the card opens a PR (`create_pr`) and its project is a repo linked to the card's workspace with a GitHub address | a `GH_TOKEN` / `GITHUB_TOKEN` the card holds, or the owner's GitHub connection under the owner's "Who can use it" rule (same rule as the spawn and the session broker) |
| Repo checkout | the card has a project | `resolveWorkdir` finds the folder |
| Google read | the card text names Gmail or "Google Drive / Docs / Sheets / Calendar" | the same state the decision's Connect button uses is `ready` |
| Secrets | the card names `$NAME`, `${NAME}` or `{{secret:NAME}}` (a credential-looking name; platform names such as `CC_*`, `GH_*` are ignored) | the card's session holds the name (workspace / owner scope, D4 allow list, bot pack) |

Nothing here widens a rule, a connector list or an allow list: "supplied automatically"
means the owner's existing grants are used as they are.

## A gap

- The first card that hits a gap raises ONE decision (on that card). Its key is per
  workspace and per fix, e.g. `ws|github|access_rule|u21|general` or `ws|secret|GHL_PIT`.
- Every later card with the same key attaches to it (`card_access_waits`) and raises
  nothing; its timeline gets one "Waiting for access before start" line.
- Option A names the service, so the decision shows its Connect / Grant button (or the
  masked secret form for a missing secret). Option B "Start the waiting cards without …"
  waives the gap: waiting cards and later cards start without it.
- A tooling gap a bot can fix (the repo folder is missing) wakes the card's owner bot
  once (`access_tooling` card wake) instead of asking the owner; with no bot it is a decision.

## Restart

`startCardAccessTick` (host only, every 60 s) re-checks each open gap's own item for a
card that waits on it. When it works, the gap is resolved, the decision is withdrawn if
still open, and every waiting card is started again (10 per tick). If the decision's card
was cancelled while others still wait, the decision is raised again on the next card.

## Secret requests from a running card

`POST /api/objectives/:id/request-secret` answers `already_available` for any name the
card's session already holds (Full Auto or not). A name saved for the workspace that the
card's agent may not hold is not a new paste: it joins the `secret_policy` decision and
the response carries `saved_not_allowed`.

## Stale requests clear themselves

A request already pending on a card (`objectives.needs_secret`) is dropped when the name
becomes available to that card's session (`cardHoldsSecret`; for a login form, every
required `NAME_<FIELD>`), or when the card is done / cancelled. It runs right after any
secret save (`onSecretSaved` in `secrets-store.ts`), once at boot and every minute
(`services/secret-request-sweep.ts`). A name saved but not allowed for the agent stays.
Clearing never restarts a card; one activity line names what was cleared. Needs you >
Blocked work then no longer lists the card for it. A request filed under a different name
than the one saved (e.g. asked `GROK_SESSION_COOKIE`, saved `SSO`) is not matched by
guessing: the card's worker or owner removes it with
`DELETE /api/objectives/:id/needs-secret/:name`.

## A PR card without GitHub is blocked on every spawn path (obj 904732)

Twelve your-org website cards (create_pr, worked as `cto`, owned by Example SEO, whose
bot pack has no GitHub) restarted 5 to 30 times each in December 2026 (about $34): the
check above ran only in `startSession`, and follow-ups, card wakes, retries and decision
restarts respawn through `sendFollowUp`.

Now, for a card with `create_pr` whose project is a GitHub repo
(`services/card-github-guard.ts`, `checkGithubAccess`), every spawn path checks:

- **Push auth for the repo**: the repo must be linked to the card's own workspace
  (`repo_not_linked` otherwise), and the card must get a GitHub login by the broker's own
  rule (`githubSessionAccess`: `not_connected`, `bot_scope`, `no_grant`, `access_rule`, …;
  a `GH_TOKEN` the card may hold counts). On the host a live probe also asks GitHub
  whether that login may push (`push_denied`, `token_rejected`, `repo_not_visible`);
  it is cached 10 minutes, refreshed before a fresh start and on the tick, and a network
  error never blocks.
- **A git identity**: `GIT_IDENTITY` would not be `absent` (`no_git_identity`).

Where: `startSession` (start, stall watchdog, queue drain, tick restarts) through
`enforceCardAccess`; `sendFollowUp` (follow-ups, card wakes, usage-limit and overload
resumes, abnormal-end and no-output retries, boot resume, decision restarts) and
`reopenObjective` through the sync `enforceGithubAccessForSpawn`. Planner respawns are
not held (they write no commits).

A gap: nothing is spawned or spent, the card gets `has_blockers = 1` and
`blocked_reason = 'github-access'` (another reason is never overwritten), a `working`
card goes back to `queue`, and the error reads "needs GitHub access for <owner/repo>
(<cause>)". It attaches to ONE decision per workspace + repo + cause, with one note per
card. There is no "start without GitHub" option: option B is "Keep the cards blocked",
and choosing it never waives the gap. The tick re-checks every minute; once GitHub works
it clears the block on every waiting card, withdraws the decision and restarts the queued
ones (a card in review is only unblocked).


`settings.card_access_preflight_enabled='0'` (or env `CC_CARD_ACCESS_PREFLIGHT=0`) turns
the check off. Any error inside the check lets the card start as before.

Code: `app/server/src/services/card-access-preflight.ts`, `card-github-guard.ts`. Tests:
`services/card-access-preflight.test.ts`, `services/card-github-guard.test.ts`, `routes/objective-needs-secret.full-auto.test.ts`.
