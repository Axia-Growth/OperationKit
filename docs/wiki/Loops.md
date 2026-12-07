# Loops

A **loop** is a project with one goal, owned by exactly one bot, that a person signs off. Example: "Knowledge
base update" holds the memory redesign card and its child cards. The loop records who asked and why, the
cards doing the work, progress updates, decisions, and a timeline. The owner bot keeps it moving and marks it
complete when the goal is met. A person then closes it or sends it back.

Design: [docs/design/LOOPS.md](../design/LOOPS.md) (obj 902193). Built by cards 902218–902226.

Loops replaced two older features that were both called "loops" (removed in obj 902226, see
[What was removed](#what-was-removed)).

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

- Only the owner bot marks a loop complete, with a summary and one outcome per part of the goal. It is
  refused while a linked card is queued or working or a decision on the loop is open.
- Only a person closes, sends back, drops or reopens. Who may: an admin of the loop's workspace, or the person
  who asked (`mayPersonCloseLoop`, `services/loops/access.ts`). These routes are browser-only, never an
  agent key. Nothing auto-closes.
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
