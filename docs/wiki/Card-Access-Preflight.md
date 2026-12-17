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

## Switches

`settings.card_access_preflight_enabled='0'` (or env `CC_CARD_ACCESS_PREFLIGHT=0`) turns
the check off. Any error inside the check lets the card start as before.

Code: `app/server/src/services/card-access-preflight.ts`. Tests:
`services/card-access-preflight.test.ts`, `routes/objective-needs-secret.full-auto.test.ts`.
