# Shared allowance for automatic bot actions

One allowance, counted per bot and per goal, for the things a bot starts on its own.
Code: `app/server/src/services/shared-allowance.ts`. Rule text: `app/server/src/services/urgency-rule.ts`.

## What counts

| Automatic action | Counted from (rows that already exist) |
|---|---|
| A scheduled follow-up set in an automatic turn | `bot_followups` rows with `hop > 1` |
| A stall-watchdog restart | `activity_log` rows titled `stall_auto_restart` |
| A time-limit continuation (after PR 1267) | `objective_job_attempts` rows of kind `time_limit_continue` |
| A card a bot files in an automatic turn | one `activity_log` row titled `bot_auto_card_filed`, joined to `bot_job_origins` and `loop_cards` |

A goal is a loop. A card with no loop counts under its bot only. The window is any rolling 24 hours.
Counts are read from the database every time, so they survive a restart or a deploy. There is no new table.

## Limits (admin-changeable, read at point of use)

| Setting | Default |
|---|---|
| `shared_allowance_per_goal` | 12 |
| `shared_allowance_per_bot` | 30 |
| `shared_allowance_urgent_reserve` | 3 per goal |

Admins see and change them under Automations → System, in the "Shared allowance for automatic bot actions" panel right under Queue auto-start (`GET/PUT /api/admin/shared-allowance`, admin only on the server; the panel is also not shown to a non-admin). The same panel lists what each bot and each goal has used in the rolling 24 hours.
The existing limits are unchanged and still apply first: `bot_followups_max_pending`, `bot_followups_max_hops`,
one stall restart per stall, the bot-to-bot reply wake hourly limits, and the CI follow-up cap per PR.
The allowance can only stop an automatic action. It never raises a cap set elsewhere.

## When it is used up

The action is refused with a plain result, for example `allowance used: 12 of 12 for L-63 in the last 24 hours`.
One report is posted on the goal saying what is done and what is left, and the bot starts nothing more.
It is not a Needs you ask: no decision is raised and the card is not marked blocked.

## A person is never limited

A message a person typed, a start or restart a person clicked, and work in the turn a person's typed message
started are not counted and not refused.

## What counts as urgent

Urgent is only: (a) a person said so in a typed message or a decision answer, (b) the live server is down or a deploy failed or rolled back, (c) a secret or data exposure. Urgent work goes first in order and may use a small reserve (default 3 per goal, admin-changeable) after the allowance is used. A bot or worker cannot mark its own work urgent: the mark comes from the server record of (a) or from the server's own signal for (b) and (c), never from text a bot wrote.

The mark is read by `urgentMarkForGoal` from: a loop item or decision answer written by a person, the person's
latest typed chat message to the owner bot that names the goal, the deploy record (`dev_ops_deploys` failed or
rolled back), and the exposure signal (`activity_log` blocker titled `secret_exposure`). No tool takes an
"urgent" argument from a bot.

## Not part of this

No money charges, no spend penalties, and no way for one bot to report or flag another.
