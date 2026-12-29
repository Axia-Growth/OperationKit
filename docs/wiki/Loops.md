# Loops

(On screen this is called a **Goal** — see [Why two names](#why-two-names). This page keeps the name "loop",
since that is what the code, the API and L-<number> references call it.)

## In plain words

- **A goal is one thing, small or large, that a bot keeps moving until a person signs it off.** "Fix the
  login bug" can be a goal; so can "Redesign the knowledge base".
- **Goals vs the Board.** The Board holds the cards inside a goal. Each card is one piece of the work, usually
  one AI work session. The goal is the reason those cards exist: one goal, who asked for it, progress updates,
  decisions and a timeline. One goal can hold one card or twenty.
- **How a goal starts.** Ask a bot for work in chat. It opens the goal and files the cards. You do not create a
  goal by hand.
- **How it ends.** The bot marks the goal complete when it is met. A person then closes it, or sends it
  back with a note.

Goals are listed on the **Feed** page and on each agent's Goals tab.

## Why two names

The screen says "Goal"; the code, the database, the API, MCP tools and `L-<number>` references all still say
"loop" (obj 904234, PR only — Operator has not approved a code-level rename). The rest of this page uses "loop"
throughout, since it is documenting the code.

## Details

A **loop** is a project with one goal, owned by exactly one bot, that a person signs off. Example: "Knowledge
base update" holds the memory redesign card and its child cards. The loop records who asked and why, the
cards doing the work, progress updates, decisions, and a timeline. The owner bot keeps it moving and marks it
complete when the goal is met. A person then closes it or sends it back.

Design: [docs/design/LOOPS.md](../design/LOOPS.md) (obj 902193). Built by cards 902218–902226.

Loops replaced two older features that were both called "loops" (removed in obj 902226, see
[What was removed](#what-was-removed)).

## What a person reads first (obj 904932)

A loop's `goal` is one checkable statement written for the bots ("One open PR on … with CI green"). A person
reads plain words first:

- **Plain summary.** `loops.plain_summary` is one short sentence a business owner can read (200 characters at
  most, optional). Whoever starts or edits the loop writes it (`plain_summary` on `POST /api/loops`,
  `PATCH /api/loops/:id`, the `start_loop` chat tool and the `start_loop` / `update_loop` MCP tools). Nothing
  writes it with a model at render time. The goal list and the goal page lead with it; a loop without one
  shows its **title** instead (`loopPlainSummary` in `shared/loops.ts`).
- **Details.** The full goal is never removed. On the goal page it sits under **Details** in the Goal card,
  with its markdown rendered. While a loop waits for sign-off the full goal stays open next to what was done.
- **A decision shows once.** On the goal page every open decision is shown in full under **Needs you**, with
  its answer buttons. The card it belongs to shows a short **Decision waiting** link to it under Cards, not a
  second copy. A decision the page could not read above is still shown on its card row, so there is always
  one place to answer it.
- **Previews are clean text.** A latest-update or summary preview in a list goes through the one shared
  helper `plainPreview` (`shared/text.ts`): markdown markers are stripped (a link keeps its text) and the cut
  falls on a word boundary. Full views (the timeline, Details) render the markdown.

## Switch

Everything is off until `settings.loops_enabled = '1'` (read at point of use). While off, the Feed nav entry,
the bot Loops tab, the chips, the chat tools, the prompt block, loop wakes and the sweep all stay out of the
way, prompts are byte-identical, and `/api/loops/*` answers `403 loops_disabled` (except
`GET /api/loops/status`, which always answers `{enabled}`).

| setting | default | meaning |
|---|---|---|
| `loops_enabled` | off | the kill switch for the whole feature |
| `loops_stuck_after_hours` | 48 | no progress for this long marks an open loop **stuck** |
| `loops_idle_nudge_hours` | 12 | a High Agency owner gets one nudge wake on a loop idle this long |
| `loops_wake_post_to_chat` | off | a wake about a loop writes its answer to the loop only; on = also a chat line |

## Lifecycle

```
            bot: mark complete            person: close
   open ───────────────────────▶ review ────────────────▶ closed
    ▲  ◀───────────────────────    │
    │      person: send back       │ person: drop
    │                              ▼
    └──── person: reopen ──────── dropped  (also from open)
```

- A helper bot may post updates, file new cards into the loop and link cards that are its own; it unlinks only a
  card it linked itself. Only the owner bot moves or unlinks other cards, adds or removes helpers and hands off.
  Being a helper gives a bot no new workspace, tool, secret or connected account.
- Only the owner bot marks a loop complete, with a summary and one outcome per part of the goal. It is
  refused while a linked card is queued or working or a decision on the loop is open.
- Only a person closes, sends back, drops or reopens. Who may: an admin of the loop's workspace, or the person
  who asked (`mayPersonCloseLoop`, `services/loops/access.ts`). These routes are browser-only, never an
  agent key. Nothing auto-closes.
- **Close also closes the cards (obj 902832).** The Close box is ticked "Also mark N review cards done". A card
  with an unmerged pull request, a failed AI review, an open decision or a blocker is never closed this way: it
  stays open and is listed with the reason. "Ready to close" rows on the Feed and on Needs you have a one-click
  Close with an Undo, and several ticked loops close in one click. Undo puts the loop back in review and the
  cards it closed back in review.
- **FYI loops (obj 902832).** When no card in the loop shipped a change (no pull request, nothing written or sent
  outside), the owner bot may complete it as an FYI: it shows as "Completed (FYI)" in the Feed and never waits in
  Ready to close. The server checks this itself; if it cannot prove it, the loop goes to review as usual.
- **Read-only cards close themselves (obj 902832).** A top-level card in a loop that finished cleanly with no pull
  request and no outside write, send or spend goes to done by itself, and its summary and ARTIFACT.md link are
  posted on the loop timeline. Anything the server cannot prove read-only still stops for a person. Switch:
  `settings.loops_auto_close_readonly_cards` (on by default; `0` turns it off).
- The feed shows ONE status per loop from `loopDisplayStatus()` (`app/shared/loops.ts`): needs you, stuck,
  working, complete and waiting for review, closed, dropped. The client never re-derives it.

## Who can own a loop

- An installed chat bot allowed in the loop's workspace (by its chat slug, e.g. `operation-kit-dev`).
- A **registered outside bot** (obj 902362): a bot-registry entry with no chat bot installed here, such as the
  Grok assistant "Operation Kit", which already owns cards through `owner_bot`. `owner_bot`, `as_bot`, helpers,
  handoff and the owner filters accept its registry id, name, alias or slug; the loop stores the entry's FIRST
  chat slug (`operation-kit`) so reads, wakes and owner checks see one identity. An admin-set workspace access row
  for that slug binds it; with none it is bounded by the person (key) acting for it. Code:
  `resolveLoopBotSlug` / `registeredOutsideLoopBots` / `loopBotRefusal` in `services/loops/access.ts`.
- Anything else is refused: a typo, an empty owner, a registry entry with no chat slug. Nothing falls back to
  another bot. To make another outside assistant loop-capable, register it with a chat slug
  (`settings.bot_registry_additions`, the app's "Register this bot"). An outside owner has no in-product chat turn,
  so loop wakes for it take the same path as its card wakes (the outside webhook).

## Where things live

| Piece | Code | Page |
|---|---|---|
| Tables `loops`, `loop_cards`, `loop_bots`, `loop_events` (append-only) and the service | `db/schema/loops.ts`, `services/loops/` | this page |
| REST API, permissions, MCP tools | `routes/loops.ts`, `services/loops/access.ts`, `routes/agent-mcp.ts` | `docs/api/README.md#loops` |
| Decisions on a loop (`decisions.loop_id`) | `routes/decisions.ts`, `services/decision-*.ts` | [Decision-Briefings.md](Decision-Briefings.md) |
| Bot chat tools, the loops prompt block, loop wakes | `services/agent-chat/loop-tools.ts`, `services/loops/prompt.ts`, `services/agent-chat/loop-wakes.ts` | — |
| Card worker's "Part of a loop" line | `services/loops/worker-prompt.ts`, `GET /api/internal/objectives/:id/loop` | — |
| Sweep (card mirror, stuck, idle nudges, bell alerts) | `services/loops/sweep.ts`, `sweep-host.ts` (host only, every 5 min, no model) | — |
| Unstick: the owner bot is woken when a loop goes stuck (or from the Unstick button), then the fallback bot, then the person | `services/loops/unstick.ts`, `unstick-host.ts`, `lib/unstick-wake.ts`, `client/src/components/loop-page/UnstickButton.tsx` | `tests/smoke/loop-unstick/` |
| High Agency "Close your loops" step and wake routes | `services/agent-chat/high-agency.ts`, `routes/internal-loop-wake.ts` | — |
| Feed `/feed` (top-level nav item with the badge; `/loops` redirects there; obj 902316): decisions pinned, then every other loop open → ready to close → closed by last worked on, paged by `GET /api/loops/feed` | `client/src/components/feed/`, `server/src/services/loops/feed-page.ts` | `tests/smoke/calm-902316-feed/` |
| Bot Loops tab | `client/src/components/loops/`, `agent-chat/BotLoopsTab.tsx` | `tests/smoke/loops-feed/` |
| Loop page `/loops/:id`, review view, loop chips | `client/src/components/loop-page/` | `tests/smoke/loop-page/` |
| Loop events in the event log (`loop.*` kinds) | `services/memory-log/ingest/sources-loops.ts` | [Event-Log-Ingest.md](Event-Log-Ingest.md) |
| One-time import of the old open-loops lists | `services/loops/import.ts`, `scripts/loops-import.ts` | [Loops-Import.md](Loops-Import.md) |

Every "who may see or write this loop" check goes through `services/loops/access.ts`. A loop outside the
caller's view is a 404, never a 403. Loop prose (goal, context, quoted request, updates, helper replies, a
loop decision's answer) reaches a model only inside a `source="loop"` untrusted frame (boundary 21 in
`docs/security/untrusted-content.md`).

## What the bot sees

On every chat turn, card wake and bot-to-bot wake, a bot with the `loops` tool gets `loopsPromptBlock`: a
short server-built list of its open loops from the database (number, title, status, counts, times; no loop
prose). It is the only loops block in the prompt.

## What was removed

obj 902226 removed both older features in one PR, so there was never a time with two loops blocks in a prompt.

**The vault loops tracker (operator).** `services/loops.ts` (markdown files under
`workspaces/operator/loops/`), the Assistant 07:00 Telegram nudge (`services/briefing-nudge.ts`, its start in
`index.ts`, and the `assistant_nudge_enabled` install default), and `scripts/loop-closer-nudge.mjs`. The
`loop-closer-nudge-operator` routine row is **disabled, not deleted** (its run history stays), once per install
at boot (`db/retire-loop-closer.ts`), with a pause reason that points at the design. The content-owner setup no
longer creates a `loops/` folder, and the Granola intake template hands action items to the owner's bot instead.

**The per-bot open-loops list.** `services/agent-chat/open-loops.ts` (the `open-loops.md` prompt block, the High
Agency reconcile step, the "Waiting on" chat digest and `settings.open_loops_bots`), the derived open-loops note
in `services/memory-log/derived-notes.ts` (the journal half stays), and the `open_loop` family of the vault
backfill and the cite backfill. The journal roll-over hook that shared the digest's wake-ended hook lives on in
`services/agent-chat/bot-memory-hook.ts`.

**What stays.** No knowledge-base file is deleted or edited: the `loops/` folders and every `open-loops.md`
stay where they are as history, and `vault_path` does not change. The event log is append-only, so every old
`note.open_loop` row stays and the kind stays in `MEMORY_EVENT_KINDS`. The bot-memory redactor still scrubs an
`open-loops.md` write (an old agent file may still write one). `openLoops` in `GET /api/briefing/briefing` and
MCP `board_briefing` is a different thing (it reads `tasks/*.md`) and is unchanged.

## Unstick: a stuck loop gets picked up (obj 902669)

A loop marked Stuck used to sit until a person noticed. Now:

1. **By itself.** When the sweep marks a loop stuck it wakes the owner bot once for that stuck period. The wake carries
   the goal, the card list, open decisions and the stuck reason. The timeline gets "woken to unstick". A later sweep
   does not wake it again while the loop stays stuck.
2. **From a button.** The loop page and every Stuck row on the Feed have **Unstick**. It starts the same wake right
   away and the timeline records who pressed it. `POST /api/loops/:id/unstick`, a person signed in to the web app only.
3. **What the bot must do.** End the wake with exactly one of: mark the loop complete with evidence, file or restart
   the next card, raise a decision on the loop (only a real owner decision), or hand the loop off. It posts one loop
   update saying which and why.
4. **If that does not work.** The owner bot could not be woken, or the wake ended and none of the four happened: the
   workspace fallback bot is woken (`settings.loops_fallback_bot:<workspace>`, else `loops_fallback_bot`, else an awake
   High Agency bot of that workspace). If no bot can take it, the loop shows **Needs you** with the reason in plain
   words and a "Try Unstick again" button.
5. **What a wake can never do.** It is the bot, never the person: it cannot approve or run a merge, a deploy or a
   migration, answer a decision, or close or drop a loop. The merge, deploy and Cloudflare chat tools are refused and
   not offered during an unstick wake (`UNSTICK_WAKE_REFUSED_TOOLS`).

No new time limits: the only clock is the existing `loops_stuck_after_hours`. State lives in four additive nullable
columns on `loops` (`unstick_stage`, `unstick_reason`, `unstick_event_id`, `unstick_wake_id`) and three timeline kinds
(`unstick_wake`, `unstick_failed`, `needs_person`). Tests: `services/agent-chat/loop-unstick.test.ts`,
`routes/loops.test.ts`, `LoopPage.test.tsx`, `FeedPage.test.tsx`.
