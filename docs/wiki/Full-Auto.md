# Full Auto

Full Auto stops the owner being asked for routine things the install can already answer, while a given bot works in
a given workspace. It is **off by default** and only an admin signed in to the app in the browser can turn it on.

Where: **Settings → Full Auto** (`/settings/full-auto`). One card per workspace, one switch per bot in it. Since obj 902858 the same switch for one agent is also at the bottom of the agent's Settings → Autonomy tab (same route, same checks, same audit row).

- **Each bot has its own switch.** Turning it on for Operation Kit Dev in `operationkit` does not turn it on for any
  other bot there, or for Dev in another workspace.
- **"Turn on for all bots in this workspace"** switches on every bot that may work in that workspace, in one go. It
  is a bulk action, not a master switch: afterwards each bot is an ordinary switch again and can be turned off on its
  own. A bot given the workspace later starts off. Other workspaces never change. "Turn off for all" is the reverse.

**Full Auto is not Full access.** Full access ([Bot Full access](./Bot-Full-Access)) gives a bot extra tools in
one workspace. Full Auto gives no one a new tool, key or permission. It only stops routine asks.

Since obj 902855 both switches sit on one [Autonomy Ladder](./Autonomy-Ladder.md) in the agent's settings: Full Auto is
the switch that separates "Work autonomously" from "Auto-ship routine work". The Settings page no longer needs a warning
that the two differ; it points to the ladder.

## What changes when it is on for a bot

| Routine ask | With Full Auto on for that bot in that workspace |
|---|---|
| "Please merge my PR" | If the bot has an **active merge grant** in that workspace, it merges its **own** card once the AI review passed and CI is green. The grant does not need "Merge without asking me each time" ticked. It is the same server sweep and the same merge checks as a standing merge. |
| "Please paste API key X" (a worker's `request_secret` on a card the bot works) | If this card's session already holds X (vault, at the card's scopes, after the env allowlist), the worker is told to use it and the owner is not asked. A missing key still asks. |
| "May I go ahead?" on reversible work inside the card | The worker prompt tells it not to ask, and to report instead. |

When it is off, everything behaves exactly as before. A card no bot works (plain `general` agent) is never affected.

## What it never does (hard stops)

These still refuse, or still ask the owner, with Full Auto on:

- Move money, pay, or submit bank or payment details. A secret request for a bank or payment credential
  (`STRIPE_*`, `PLAID_*`, `*BANK*`, `IBAN`, ...) always asks, even when the vault has it.
- Revoke, replace or mint credentials, or widen a key's scopes.
- Change Cloudflare DNS or Access. A secret request for a DNS or Cloudflare credential always asks.
- Merge a reserved pull request (PR 645).
- Merge or deploy a production-issue fix (`isProductionIssueCard()`).
- Merge a public release with a CodeQL high outside tests (that path is Dev's repo-rights tool; Full Auto does not
  open it).
- Merge without a passing AI review and green CI. Red CI refuses; running CI waits.
- Deploy. Merged is not live. Full Auto does not touch `auto_merge_enabled`, `auto_deploy_enabled`,
  `dev_auto_deploy_enabled`, the code-health job, the knowledge curator or the fallback git identity.

## Merge grants

Full Auto never creates a merge grant. A bot with Full Auto on and no active merge grant merges nothing on its own,
and its row on the Settings page says so ("No merge grant"). Give one in **Bots → the bot → Settings → Approve on my
behalf**.

Only the bot's **own** cards merge (`cardOwnerBot`), only in the grant's workspace, and only when Full Auto is on for
the grant's own bot.

## Audit

Every switch is a row in `full_auto_audit` (workspace, bot, before, after, `via` = one bot or all bots, who, when)
and one activity line (`metadata.kind = 'full_auto_setting'`). The bulk action writes one audit row per bot. A merge
made because Full Auto was on is audited like a standing merge (`agent_key_label = standing:<slug>`) and its message
says "Full Auto is on for <bot>". An answered secret request writes an activity line `full_auto_secret_available` with
the names (never a value).

## Code

- `lib/full-auto-switch.ts` — the switch read (`isFullAutoOn(db, workspace, slug)`, fails closed).
- `services/full-auto.ts` — per-bot set, the all-bots bulk set, audit, Settings status, hard-stop list, which bot
  works a card (`cardBotSlugs`), secret triage, worker prompt block.
- `services/delegated-approvals.ts` — `findActiveGrant` / `listStandingGrants` treat Full Auto for the grant's bot as
  the standing tick.
- `services/standing-merge.ts` — the unchanged sweep.
- `routes/admin-full-auto.ts` — `GET /api/admin/full-auto`, `PUT /api/admin/full-auto/:workspace/bots/:slug
  {enabled}`, `POST /api/admin/full-auto/:workspace/all-bots {enabled}`.
- `routes/objective-needs-secret.ts` — `request_secret` triage.
- Client: `components/settings/SettingsFullAuto.tsx`.

Why per bot: the owner decided on 2026-11-26 that Full Auto is per bot plus a workspace "on for all" action, so
turning it on for one bot never silently widens what another bot in the same workspace does without asking.
