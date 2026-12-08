# Linear intake

Plan in Linear, run on the board. When a Linear issue moves into **Todo** (or the start state you pick), Operation Kit files it as a queued card in the workspace you mapped. Queue auto-start then runs it. Linear's blockers hold the card until they are done.

## What happens

- **Moving an issue to Todo files one card.** The card's title is the issue title. Its description is the issue description, under a line naming the issue and asking the worker to put the issue ID in the branch and PR title, so Linear links the PR and moves the issue when it merges.
- **The hold label stops it.** An issue with the route's hold label (default `hold`) is not filed. Adding the label to an issue whose card is still queued holds the card; removing it releases the card.
- **Blockers hold the card.** If the issue is blocked by other issues, the card is held with "Linear: waiting on KUM-16" until each blocker is done in Linear or its own card is done.
- **One card per issue.** A redelivered webhook, or another update to the same issue, never files a second card while the first is open.
- **People's holds win.** A hold someone typed on a card (anything not starting with "Linear: ") is never changed or cleared.

Nothing here starts a session, merges or deploys. Starting is queue auto-start's job, with its usual seat, session and budget checks.

## Set it up

1. **Map a team.** `POST /api/linear-intake/routes` as an admin in the browser, with `workspace`, `team_key` (for example `KUM`), and optionally `project` (the board project), `linear_project_id` (only that Linear project), `start_state` (default `Todo`) and `hold_label` (default `hold`).
2. **Add the webhook in Linear.** Settings → API → Webhooks → New webhook. URL: `https://<your install>/api/webhooks/linear/<workspace>`. Data change events: **Issues**. Copy the signing secret.
3. **Save two secrets at workspace scope:** `CC_SERVER_LINEAR_WEBHOOK_SECRET` (the signing secret) and `CC_SERVER_LINEAR_API_KEY` (a Linear personal API key; Operation Kit reads each issue and its blockers with it). Both are server-only: no card session or bot can use them.
4. **Switch it on:** `PUT /api/linear-intake/settings` with `{ "enabled": true }` as an admin in the browser (optionally `max_cards_per_hour`), and turn on queue auto-start for the workspace with a job time limit (Workflows → Runs → Queue auto-start).

## Safety

- Each delivery's `Linear-Signature` (HMAC-SHA256 of the raw body) is checked, and a `webhookTimestamp` more than a minute away is refused. Without the signing secret every delivery is refused.
- The issue is re-read from Linear's API, not taken from the webhook body.
- Only issues in a mapped team (and project, if the route names one) do anything.
- New cards are capped per workspace per hour (`settings.linear_intake_max_cards_per_hour`, default 30).
- Anyone who can move issues into Todo in the mapped team can start work on the board. Map only teams whose members you would let file cards.

## Not yet

- Moving the Linear issue to In Progress and In Review as the card moves. Done and Canceled already follow from GitHub's Linear integration when the PR merges or closes.
- A settings page for routes. Use the API for now.
