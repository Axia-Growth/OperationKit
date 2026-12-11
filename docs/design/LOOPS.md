# Loops: bot-owned projects that Operator signs off (obj 902193)

Status: design. Nothing is built by this page. It removes the two loops features that exist today and
replaces them with one database-backed model. The work is split into the PR-sized cards in §13.

A **loop** is a project with one goal, for example "Knowledge base update". It holds the board cards
that do the work (for that example: memory redesign card #902177, its child cards #902180–#902191, and
the earlier calls-and-recordings card). It records the message or request that started it: who asked
and why. Exactly one bot owns it. The owner's job is to close it: keep the cards moving, unblock them,
post updates, and say when the goal is met. A person (Operator, on this install) then reviews it and closes
it, or sends it back.

Chat is where Operator asks questions and has ideas. When a chat request turns into work, the bot starts a
loop and tracks the work there, not in the chat. When the bot needs Operator, it adds a decision to the
loop instead of messaging him.

## 1. What changes for each person

| Who | Today | With loops |
|---|---|---|
| Operator | Asks in chat; progress comes back as chat lines and needs-you posts mixed into the conversation. Two half-features called "loops" (a vault to-do list with a Telegram nudge, and a markdown list each bot keeps). | Opens **Loops** and sees, at a glance, what needs him, what is moving, what is stuck and what is waiting for his sign-off. Reviews a finished loop on one screen: the goal next to what was done. |
| A bot | Keeps `open-loops.md` by hand (the server injects it into every prompt). Asks Operator in chat. | Creates loops through a tool, links cards to them, posts updates, raises decisions on the loop, brings in helper bots, marks the loop complete. Woken when something on its loop changes. |
| A card worker | Knows only its card. | Can read the goal of the loop its card belongs to, so it knows why the card exists. Nothing else changes. |

## 2. What exists today, and what goes

There are two unrelated features called "loops" plus some "loop" wording. Both features go. Nothing
in the knowledge base is deleted: the files stay where they are as history, and `vault_path` does not
change.

### A. The vault loops tracker (operator)

`services/loops.ts` reads and writes one markdown file per loop under
`workspaces/operator/loops/<slug>.md` (statuses pending / queued / working / done, a `party`, a
`project`, a due date). Its page (`/loops`) was removed in obj 900543 and the URL now redirects to the
board (`client/src/lib/routes.ts` `REMOVED_ROUTES`). No REST route or MCP tool serves it any more.

What still uses it:

| Piece | Where | Fate |
|---|---|---|
| `services/loops.ts` (list / create / patch / archive / migrate) | only `briefing-nudge.ts` in production; the rest is called by tests | **Deleted**, with `loops-harness.test.ts` and `loops-pending.test.ts` |
| Assistant 07:00 Telegram nudge | `services/briefing-nudge.ts` (`listLoops` → Haiku → `sendTelegram`), started in `index.ts`; gated by `assistant_nudge_enabled` (`lib/install-defaults.ts`) | **Deleted**. The Loops feed and the notification types in §11 replace it. The `assistant_nudge_enabled` default and its two install-defaults tests go with it. |
| `scripts/loop-closer-nudge.mjs` + the `loop-closer-nudge-operator` routine (a DB row on the host, not seeded in the repo) | reads the vault folder directly, sends Telegram | Script **deleted**; the routine row is **disabled** (not deleted, so its run history stays) by the removal card, with a line in its pause reason pointing here. Also drop it from `scripts/oss-strip-paths.txt`. |
| `content-owners.ts` `loopsDir`, `ensureVaultDirs`, and the granola-intake routine template ("open loops (loops/)") | creates the folder and tells the granola-intake skill to write loop files | Folder creation and the template line **removed**. The template instead tells the intake to hand action items to the owner's bot, which starts or updates a loop (§8.1). The vault skill's `loops-add.mjs` lives outside this repo; the removal card files a one-line note on the skill instead of editing it. |
| kb write-hook tests that count writes in `loops.ts`; `knowledge-base-root.consumers.test.ts` | `kb-write-hook.guard.test.ts`, `kb-write-hook.paths.test.ts`, `lib/knowledge-base-root.consumers.test.ts` | Entries for `loops.ts` removed |
| Smoke fixture mocking `GET /api/loops`, `REMOVED-SURFACES.md`, `MODULES.md`, the stale `MarkdownEditor.tsx` comment, the unused `loops: Repeat` icon key | docs and fixtures | Updated. The icon key is reused by the new nav entry. |

The `loops/` files themselves are left untouched. §12.2 covers whether any are imported.

**Not part of this feature, despite the name.** `openLoops` in `GET /api/briefing/briefing`
(`routes/briefing.ts`), `routes/internal-hermes.ts` and MCP `board_briefing` reads `tasks/*.md` through
`mentor-context.ts getOpenTasksBlock`, not the `loops/` folder. It stays, but `board_briefing` gets a new
`loops` field (§5.3) and its description stops saying "open vault loops". `routes/admin-jobs.ts`
`/assistant` reads a separate assistant `loops.md`; it is untouched.

### B. The per-bot open-loops list

Each bot on `settings.open_loops_bots` (default: Operation Kit Dev) keeps
`workspaces/<ws>/bots/<slug>/open-loops.md`. The server puts the file into every chat, card-wake and
bot-to-bot prompt, adds a reconcile step to the High Agency brief, and posts a "Waiting on <owner>"
digest into the bot's chat when a wake ends.

| Piece | Where | Fate |
|---|---|---|
| `openLoopsPromptBlock` | `services/agent-chat/open-loops.ts`; called from `engine.ts` (chat turn, `systemPromptFor`), `bot-wake.ts`, `card-wakes.ts` | **Replaced** by `loopsPromptBlock` (§8.4): a short server-built list of the bot's open loops from the database |
| `openLoopsBriefSection` | `open-loops.ts`; spliced into `buildHighAgencyBrief` / `templateFor` in `high-agency.ts` | **Replaced** by the "Close your loops" step (§8.5) |
| `postOpenLoopsDigest` + `startOpenLoopsDigestHook` | `open-loops.ts`, `open-loops-hook.ts`, wired in `index.ts`; setting `open_loops_digest:<slug>` | **Deleted**. The feed is the digest; nothing is posted into chat. |
| `settings.open_loops_bots` | read at point of use | Ignored, then the read is deleted |
| `closedLoopsGoToJournal`, the `open-loops.md` wording and folder detection | `services/agent-chat/bot-memory.ts` | Wording changed: closed loops are no longer the journal's job. The memory folder is detected by `profile.md` / `journal.md` only. |
| Derived open-loops note | `memory-log/derived-notes.ts` (`deriveOpenLoops`, `renderOpenLoopsFile`, the `open-loops.md` half of `rebuildBotNotes`), `rebuild-notes.ts`, `scripts/memory-rebuild-notes.ts` | The open-loops half is **deleted**; the journal half stays |
| `note.open_loop` kind, the `open_loop` backfill family, `open-loops.md` in `CITE_BACKFILL_FILES` and `bot-memory-redact.ts` | `shared/memory-log.ts`, `memory-log/backfill/*` | The **kind stays** (the event log is append-only and old rows keep it). The backfill family and cite-backfill entry are removed so no new ones are written. The redact regex keeps the file name (harmless, and the file may still be written by an old agent file). |
| `text-page.ts` | generic pager also used by `read_file` | Kept; only its comment changes |
| Docs | `docs/wiki/Open-Loop-Tracking.md`, `Cited-Derived-Notes.md`, `Bot-Memory.md`, `Event-Log-Backfill.md`, `docs/security/untrusted-content.md` (boundary 13), `README.md`, `docs/product/01-what-it-is.md`, the three `CLAUDE.md` sections | Open-Loop-Tracking page replaced by a `Loops.md` page; the others are edited. Boundary 13 is retired (the new prompt block is server data, see §10.4). |

The `open-loops.md` files stay in the vault. §12.2 covers importing them once.

### C. Wording only

"Close the loop" in the High Agency activation prompt (`high-agency.ts activationPrompt`, pinned
verbatim by its test and quoted in `CLAUDE.md`) is about cards. It is kept word for word; the brief's
step list is what changes (§8.5). The kitchen loop (`services/kitchen-loop.ts`) is unrelated and is not
touched.

## 3. Data model

All tables are in the main SQLite DB, added by a new `db/schema/loops.ts` `initLoopsSchema(db)` called
from `db/index.ts` (the usual idempotent `CREATE TABLE IF NOT EXISTS` + `PRAGMA table_info` pattern).
Every table is additive except the `decisions` rebuild in §7. Text columns that can hold free text
(`goal`, `context`, `origin_excerpt`, `body`, notes) go in `SCRUBBED_TABLES`, so a key pasted into a
loop is redacted on write.

### `loops`

| column | type | meaning |
|---|---|---|
| `id` | INTEGER PK | Loop number, shown as `L-<id>` so it never reads as a card number |
| `workspace` | TEXT NOT NULL | The ONE workspace the loop lives in. Never changes after creation. |
| `title` | TEXT NOT NULL | Short name, e.g. "Knowledge base update" |
| `goal` | TEXT NOT NULL | One checkable statement: what is true when the loop is done |
| `context` | TEXT | Why, constraints, what was agreed (a few sentences) |
| `state` | TEXT NOT NULL CHECK IN (`open`,`review`,`closed`,`dropped`) | Stored lifecycle (§4) |
| `owner_bot` | TEXT NOT NULL | Chat slug of the ONE owner bot |
| `requested_by_user_id` | INTEGER | The person who asked (NULL when a bot started it on its own, e.g. a High Agency wake) |
| `origin_kind` | TEXT NOT NULL CHECK IN (`chat`,`card`,`decision`,`wake`,`api`,`manual`,`import`) | Where the request came from |
| `origin_ref` | TEXT | Pointer to the source: `chat:<agent_chat_messages.id>`, `card:<id>`, `decision:<id>`, `wake:<card id>`, `api:<agent key label>`, `import:<vault path>#L<n>` |
| `origin_excerpt` | TEXT | The asking message, quoted (≤ 1,000 chars, scrubbed). Server-copied from the source row, never model-written. |
| `origin_why` | TEXT | The bot's one-line reading of why it was asked |
| `completed_at`, `completion_summary` | TEXT | Set by "mark complete" (§4) |
| `completion_outcomes` | TEXT (JSON) | `[{criterion, evidence, card_ids?, pr_urls?}]` from "mark complete" |
| `closed_at`, `closed_by_user_id`, `close_note` | | Set by a person's close or drop |
| `sent_back_count` | INTEGER DEFAULT 0 | How many times review sent it back |
| `last_bot_activity_at` | TEXT | Last loop event written by the owner bot or a helper. Orders the bot's Loops tab. |
| `last_activity_at` | TEXT | Last event by anyone, including mirrored card changes. Orders the org feed. |
| `health` | TEXT CHECK IN (`ok`,`stuck`) DEFAULT `ok` | Written by the sweep (§8.6) |
| `stuck_reason`, `stuck_since` | TEXT | Why the sweep marked it stuck |
| `created_at`, `updated_at` | TEXT | |

Indexes: `(workspace, state, last_activity_at)`, `(owner_bot, state, last_bot_activity_at)`,
`(requested_by_user_id)`.

### `loop_cards` — which cards belong to which loop

| column | meaning |
|---|---|
| `objective_id` INTEGER **PRIMARY KEY** | A card belongs to at most one loop. The PK enforces it. |
| `loop_id` INTEGER NOT NULL | |
| `linked_by` TEXT | `bot:<slug>`, `user:<id>`, `system:inherit`, `system:import` |
| `inherited_from` INTEGER | Set when the card joined because its parent is in the loop (§6) |
| `linked_at` TEXT | |

A join table rather than a column on `objectives`: the objectives table is large and has a rebuild
history (`objectives-rebuild.ts`), and a join table is purely additive. Index `(loop_id)`.

### `loop_bots` — helpers

| column | meaning |
|---|---|
| `loop_id`, `bot_slug` | PK together |
| `added_by` | `bot:<owner slug>` or `user:<id>` |
| `added_at`, `removed_at` | A removed helper keeps its row for history |

The owner is NOT in this table; `loops.owner_bot` is the single owner, so "exactly one owner" holds by
construction.

### `loop_events` — the timeline

Append-only (no UPDATE or DELETE; a guard test like `memory-log-writer.guard.test.ts` checks that only
`services/loops/events.ts` inserts and nothing updates).

| column | meaning |
|---|---|
| `id` INTEGER PK | |
| `loop_id` | |
| `at` | |
| `actor_type` | `person`, `bot`, `system` |
| `actor` | user id, bot slug, or the system job name |
| `kind` | see list below |
| `body` | Short text (≤ 2,000 chars) |
| `objective_id` | The card this item is about, if any (makes the item link to the card) |
| `decision_id` | The decision, if any |
| `pr_url` | The PR, if any |
| `meta` | JSON, small |

Kinds: `created`, `update` (the bot's progress note: done / pending / next), `card_linked`,
`card_unlinked`, `card_status` (mirrored from `objective_events`: a linked card moved to working /
review / done / cancelled, or its PR opened or merged), `decision_raised`, `decision_answered`,
`helper_added`, `helper_removed`, `helper_reply`, `handoff`, `goal_changed` (old and new goal in
`meta`), `marked_complete`, `sent_back`, `closed`, `dropped`, `reopened`, `stuck`, `unstuck`.

Mirrored card events are written by the sweep (§8.6) from `objective_events`, reading forward from a
cursor (`settings.loops_card_event_cursor`), so the card paths are not changed.

### Decisions

`decisions` gets a `loop_id INTEGER` column and `objective_id` becomes nullable (§7).

### Settings (all read at point of use)

| key | default | meaning |
|---|---|---|
| `loops_enabled` | `'1'` once the UI card ships; `'0'` before | Kill switch for tools, wakes, sweep and the nav entry |
| `loops_stuck_after_hours` | 48 | No progress for this long = stuck |
| `loops_idle_nudge_hours` | 12 | High Agency bots get a nudge wake on an open loop idle this long |
| `loops_wake_post_to_chat` | `'0'` | Card-wake answers on a loop card go to the loop timeline, not chat (§8.3) |

## 4. Lifecycle and statuses

### Stored state

```
            bot: mark complete            person: close
   open ───────────────────────▶ review ────────────────▶ closed
    ▲  ◀───────────────────────    │
    │      person: send back       │ person: drop
    │                              ▼
    └──── person: reopen ──────── dropped  (also from open)
```

- **open** → **review**: only the owner bot, through "mark complete", with a summary and one outcome
  line per part of the goal. The server refuses it while a linked card is `working` or `queue`, while
  an open decision sits on the loop or a linked card, or with no summary. A card that is not finished
  but not needed any more must be cancelled or unlinked first, so the review shows the truth.
- **review** → **closed**: a person closes it (§10.2). Optional note.
- **review** → **open**: a person sends it back. A note is required; it is written as a `sent_back`
  event and wakes the owner with that note.
- **open** or **review** → **dropped**: a person drops it ("not doing this"). A bot that thinks a loop
  should be dropped raises a decision on it.
- **closed** / **dropped** → **open**: a person reopens it.
- A bot cannot close, drop or reopen. Nothing auto-closes.

### What the feed shows (derived, never stored)

Every open loop shows ONE status, computed by one shared function `loopDisplayStatus()` in
`app/shared/loops.ts`, used by the server, the feed, the bot tab, the loop page and the badge.
First match wins:

| status | label | rule |
|---|---|---|
| `needs_you` | **Needs Operator** (the person's name; "Needs you" for the viewer when it is them) | An open decision on the loop or on any linked card, OR a linked card where `needsYouReasons()` (`shared/bot-work.ts`) is not empty (sign-off, escalated review, blocker, pending secret, over ceiling…) |
| `stuck` | **Stuck** | `health = 'stuck'` (§8.6) |
| `working` | **Working** | everything else that is open |
| `review` | **Complete, waiting for review** | state `review` |
| `closed` | **Closed** | state `closed` |
| `dropped` | **Dropped** | state `dropped` |

`review` is also "needs Operator", but it is kept as its own status because it is a different kind of
ask: approve finished work, not unblock running work. The summary strip (§9.1) counts it in "Needs
you" and shows it separately.

## 5. API and bot tools

### 5.1 REST (`routes/loops.ts`, mounted at `/api/loops`)

Callers: a person (cookie), or an agent key (the Command Center connector). Reads need `board:read`;
bot writes need `board:write`. The **acting bot** for a write is server-derived inside the product:
the chat bot running the turn (chat tools), or the bot of the High Agency wake or card wake (internal
routes). An agent key is NOT a bot identity (`bot-authorization.ts`: never infer a bot from a key
label), so a key caller writing as a bot passes `as_bot`, and the server checks it the way bot jobs do
(obj 900323): the bot exists in the registry, may use the loop's workspace, and the key's person may
act there. The key id and label are recorded on every event it writes. Without `as_bot` a key acts as
its person.

| method + path | who | does |
|---|---|---|
| `GET /api/loops?workspace=&owner_bot=&helper_bot=&status=&requested_by=&q=&before=` | members, keys | Feed rows: loop + display status + card counts by group + latest `update` + requester + owner. Cursor paging on `last_activity_at` (or `last_bot_activity_at` when `owner_bot` is given). Unknown params are a 400 (same rule as obj 707003). |
| `GET /api/loops/summary?workspace=` | members, keys | Counts per display status. Feeds the nav badge and the strip. |
| `GET /api/loops/:id` | members, keys | Loop, helpers, linked cards with live status and PR state, open decisions, first page of the timeline |
| `GET /api/loops/:id/timeline?before=` | members, keys | Older timeline pages |
| `POST /api/loops` | bot; person | `{title, goal, context?, origin_why?, card_ids?, idempotency_key?, file_anyway?}`. A bot creates loops it owns. A person may name `owner_bot`. Duplicate guard: same key = the same loop; an open loop in the workspace with a near-identical title (`titleSimilarity ≥ 0.8`, `card-filing-guard.ts`) comes back as `possible_duplicate` until `file_anyway: true`. |
| `PATCH /api/loops/:id` | owner bot; person | `title`, `goal`, `context`. A goal change writes `goal_changed` with old and new; the review screen highlights it (§9.4). |
| `POST /api/loops/:id/updates` | owner bot, helper bot; person | `{body}` → `update` event (a helper's is `helper_reply`). Empty or > 2,000 chars = 400. |
| `POST /api/loops/:id/cards` | owner bot; person | `{card_ids, include_children?: true}` (§6) |
| `DELETE /api/loops/:id/cards/:cardId` | owner bot; person | Unlink |
| `POST /api/loops/:id/helpers` · `DELETE …/helpers/:slug` | owner bot; person | Add / remove a helper bot |
| `POST /api/loops/:id/handoff` | owner bot; person | `{to_bot, note}`. New owner must pass §10.3. Writes `handoff`, wakes the new owner. |
| `POST /api/loops/:id/complete` | owner bot | `{summary, outcomes:[{criterion, evidence, card_ids?, pr_urls?}]}` → state `review` (refusals in §4) |
| `POST /api/loops/:id/close` · `/send-back` · `/drop` · `/reopen` | person in the browser only (§10.2) | `{note}` (required for send-back and drop) |

`POST /api/decisions` takes an optional `loop_id`; with `loop_id` set, `objective_id` may be left out
(§7).

### 5.2 Internal mirror for card sessions

Jailed sessions reach `/api/internal/*` only through `CARD_SESSION_ROUTES`
(`lib/card-session-scope.ts`). Two additions:

- **Any card worker:** `GET /api/internal/objectives/:id/loop` (own card only) returns the loop's
  title, goal, context and owner, read-only. The worker prompt gets one line saying the card is part
  of loop `L-<id>` and what its goal is.
- **A High Agency wake** (`lib/high-agency-wake-scope.ts`): `GET /api/internal/loops?owned_by_bot=<its
  slug>`, `GET /api/internal/loops/:id`, and the bot write routes above (`updates`, `cards`,
  `helpers`, `handoff`, `complete`) and `POST /api/decisions` with `loop_id`, on loops ITS bot owns,
  in its workspace. Another bot's loop is a 403. `internal-api-gate.card-session.test.ts` must list
  them.

### 5.3 Command Center connector (MCP) and chat tools

The same nine operations, as MCP tools in `routes/agent-mcp.ts` (each a loopback call to the REST
route above, so the REST guard is the one permission check) and as chat tools in a new
`services/agent-chat/loop-tools.ts`:

`list_loops`, `get_loop`, `start_loop`, `post_loop_update`, `link_loop_cards`, `unlink_loop_card`,
`add_loop_helper` / `remove_loop_helper`, `handoff_loop`, `complete_loop`.

- The chat tools are implied by `create_objective` (like `raise_decision`), so no agent file needs
  editing.
- `create_objective` and `repo_session_start` get an optional `loop_id`: the new card is linked in the
  same transaction.
- `raise_decision` (chat and MCP) gets an optional `loop_id`.
- Tools that change a card (`link_loop_cards`, `unlink_loop_card`, `complete_loop`) go in
  `SELF_ACTION_TOOLS`, so the bot is not woken by its own change.
- `board_briefing` and `get_attention` add a `loops` block: the caller's open loops that need the
  person, are stuck, or wait for review.
- The OpenAPI spec (`api/agent-openapi.ts`) and `docs/api/README.md` document the routes.
  `agent-key-guard.ts` allows them for keys.

## 6. Linking cards to a loop

- **One loop per card.** Linking a card that is in another loop is refused with the other loop's id.
  A person may move it (`move: true`); a bot may move it only between two loops it owns.
- **Same workspace only.** A card in another workspace is refused as "not found".
- **Children come along.** `include_children` (default true) links the card's whole subtree
  (`ancestor_id` query, obj 707003) that is not already in another loop, each with `inherited_from`.
- **New children join automatically.** When a card is created with a `parent_id` whose card is in a
  loop, the insert path links it to the same loop (`linked_by = system:inherit`). One helper,
  `linkInheritedLoop(db, cardId)`, called from every card insert path (internal create, chat create,
  fanout, flow agent node, outcome intake). A guard test lists the call sites, like
  `kb-write-hook.guard.test.ts`.
- **Cards a bot files for a loop** carry `loop_id` (§5.3).
- **Existing cards**: linked by the bot (or a person on the loop page: "Link cards" with a card-number
  search, `parseCardNumberQuery`). The "Knowledge base update" example is a single call:
  `link_loop_cards {card_ids: [902177, <calls card>], include_children: true}` links 902177,
  902180–902191 (and the cancelled duplicate 902192, shown under Cancelled) in one step.
- **Unlinking** a parent does not unlink its inherited children unless `include_children` is set;
  the loop page shows them so nothing is orphaned silently.
- A card's own page shows a "Part of loop L-12: Knowledge base update" chip.

## 7. Decisions on a loop

**Rule.** When a bot needs Operator, it raises a decision on the loop (or on a linked card, which is then
on the loop too). It does not ask in chat. The briefing format, Q&A thread and apply path are the
existing ones (obj 901059 / 901084).

**Schema.** `decisions.objective_id` is `NOT NULL` today, so a decision about the loop as a whole
("should we also migrate the old notes?") cannot exist. The decisions card rebuilds the table once
(same pattern as `objectives-rebuild.ts`): `objective_id` nullable, new `loop_id`, `CHECK (objective_id
IS NOT NULL OR loop_id IS NOT NULL)`, the `decision_changes` triggers (obj 902190) re-created, and
every reader that joins `objectives` on `decisions.objective_id` moved to a LEFT JOIN with the loop's
workspace as the visibility fallback. A decision raised on a linked card gets `loop_id` filled in by
the server at raise time.

**What the person sees.**
- The Needs You stack (`/needs-you`), its count, and the decision log show a "Loop L-12: Knowledge base
  update" chip on each decision that has one, linking to the loop page.
- The loop page lists its open decisions at the top with the existing `CardDecisionPanel`.

**Answering unblocks the loop.**
- A decision on a card: the existing apply path (`decision-apply.ts`) runs unchanged, and a
  `decision_answered` event is written on the loop.
- A decision on the loop only: `applyDecision` records the choice, writes `decision_answered`, and
  queues a loop wake for the owner bot carrying the choice (§8.3). Outcome `delivered`.
- Stale rules (`decision-queue.ts staleReasonFor`) gain one case: a loop-only decision is withdrawn
  when its loop is closed or dropped.

**Chat posts.** The needs-you chat posts (`bot-attention.ts`) are not written for a card that is in a
loop; the decision is on the loop and in the Needs You stack. Cards not in a loop keep today's
behaviour.

## 8. Bot behaviour

### 8.1 Starting loops from chat

1. Operator asks for something in chat. If it is a question, the bot answers. If it is work, the bot calls
   `start_loop` (one loop per separate goal; a request with two goals starts two loops).
2. The server copies the asking message into `origin_excerpt` and sets `origin_ref =
   chat:<message id>` and `requested_by_user_id` from the turn itself (`ToolContext.turnMessageIds`),
   never from tool arguments.
3. The bot files or links the cards (`create_objective {loop_id}` / `link_loop_cards`).
4. The bot answers in chat with one line: "Started L-12 Knowledge base update. I'll track it there."
   with a link. Later progress goes to the loop, not the chat.
5. If an open loop already covers the request, the bot posts the new request as an `update` on that
   loop and says so in chat, instead of starting a second one.

A High Agency wake that starts a project starts a loop with `origin_kind = wake` and no requester.
Granola action items (§2.A) reach the owner's bot, which starts or updates a loop the same way.

### 8.2 Working a loop

- After anything that moves the loop, the owner posts ONE `update`: what is done, what is pending,
  what is next. No update when nothing changed.
- To get help, the owner adds a helper (`add_loop_helper`) and messages it with `message_bot` passing
  `loop_id` (a new optional field on bot-to-bot messages, obj 900859). The helper's reply is written to
  the loop as `helper_reply` as well as to the bot thread. A helper can read the loop and post
  updates; only the owner links cards, hands off or marks complete.
- `handoff_loop` gives the loop to another bot (e.g. the work turned out to be legal, not dev). The
  old owner stays as a helper unless it removes itself.
- `complete_loop` only when the goal is met: the summary says what was done, and each outcome line
  points at its evidence (card numbers, PR links with their merged state, a doc path). "Merged" is
  checked against GitHub (`mergedAt`), not taken from a note (obj 901495 rule).

### 8.3 Loop wakes

A loop wake is one turn of the owner bot, through the existing card-wake outbox (`bot_card_wakes`,
obj 901328 / 901394), extended with a nullable `loop_id`:

| trigger | from |
|---|---|
| a linked card ended (done, review, blocked, AI review failed, cancelled) | existing card-wake triggers; the row also gets `loop_id` |
| a decision on the loop or a linked card answered | `decision-apply.ts` |
| sent back by a person | the send-back route, with the note |
| a helper replied | `bot-wake.ts` after the helper's turn |
| the loop became stuck | the sweep (§8.6) |
| idle for `loops_idle_nudge_hours` | the sweep, only for bots with High Agency on |

Rules kept from card wakes: debounce, one turn per bot + person + workspace batch, the per-card window,
the hourly cap, `SELF_ACTION_TOOLS` so a bot's own change never wakes it.

**Where the answer goes.** A wake on a loop writes its final answer to the loop timeline as an `update`,
not to the main chat (`loops_wake_post_to_chat = '0'`). That is the "track the work in the loop, not
the chat" rule. A wake for a card outside any loop is unchanged.

### 8.4 What the bot sees on every turn

`loopsPromptBlock(slug, workspace)` replaces `openLoopsPromptBlock` in chat turns, card wakes and
bot-to-bot wakes. Server-built from the database (no file read, no model text):

```
## Your open loops (3)
- L-12 Knowledge base update — Working — 9/13 cards done — last update 2h ago
- L-15 Cloudflare Access for the API — Needs Operator (decision #4411) — last update 1d ago
- L-17 Email setup for Acme — Stuck: card #902301 blocked 3d — last update 3d ago
Helping on: L-14 (owner: legal).
```

Plus the rules (one source: `lib/loop-rules.ts`): start a loop for work, not for a question; link every
card; ask Operator with a decision on the loop, never in chat; one update per change; complete only with
evidence; you never close a loop. Capped at 20 loops (most urgent first) with a "list_loops for the
rest" line.

### 8.5 High Agency

The brief (`buildHighAgencyBrief`) changes in two places. The activation prompt stays verbatim.

- Step 2 becomes **"Close your loops"**: list your open loops, and for each one: check its cards,
  steer or restart what stalled, raise a decision where only Operator can unblock, post one update if
  something changed, `complete_loop` when the goal is met. Cards you own outside any loop: link them
  to a loop or close them.
- Step 4 ("file and start the project") becomes "start at most one new loop and its first card".

"Check every open loop frequently" is done by the sweep (§8.6), which is cheap and runs every 5
minutes, plus the event and idle wakes (§8.3). A model turn runs only when something changed or a
loop sat idle, so frequent checking does not mean frequent spend.

### 8.6 The loop sweep (no model)

`services/loops/sweep.ts`, host only, every 5 minutes, off when `loops_enabled = '0'`:

1. Mirror new `objective_events` for linked cards into `card_status` events; bump `last_activity_at`.
2. Recompute `health` for every open loop. Stuck when any of:
   - a linked card is stalled (`classifyAccountability` → `stalled`, obj 900367) or blocked, and no
     decision is open about it;
   - no `update`, `card_status` or `card_linked` event for `loops_stuck_after_hours`;
   - no open linked card and no owner activity for 24 h (nothing is running and the bot is idle).
   A change writes `stuck` / `unstuck` with the reason and queues a wake.
3. Queue idle nudges (§8.3).
4. Withdraw loop-only decisions on closed / dropped loops.

## 9. UI

All counts and statuses come from `loopDisplayStatus()`, so every surface agrees.

### 9.1 Org-wide Loops feed (`/loops`)

- A **Loops** entry in the top nav (`Layout.tsx NAV_GROUPS`), next to Bots and Board, with a badge =
  loops that need you (needs_you + review). `/loops` leaves `REMOVED_ROUTES`; the removed-surfaces
  tests are updated.
- Top strip, one tap each to filter: **Needs you N · Waiting for review N · Stuck N · Working N ·
  Closed**. The workspace comes from the top bar, as everywhere else.
- The feed reads like a social feed, newest activity first. Each entry:
  - who asked (avatar + name, or "High Agency" for a wake) → the owner bot (avatar), plus helper
    avatars;
  - title and the goal in one line;
  - the status pill (colour by status: needs you = amber, stuck = red, working = blue, review =
    purple, closed = grey);
  - the latest update, two lines, with its time;
  - card counts: "3 working · 1 in review · 8 done", and "1 decision" when one is open.
  - Tapping it opens the loop page.
- Filters: owner bot, requester, "mine" (loops I asked for).
- Mobile first: one column, the pill and the requester → bot line fit one row.

### 9.2 Per-bot Loops tab

A fourth tab on the bot page (`AgentChatPage.tsx BotView`: chat / work / activity → + `loops`): the
same entry component filtered to `owner_bot = <slug>`, ordered by `last_bot_activity_at`, with the same
status strip for that bot and a "Helping on" section below. The Work tab stays (it lists cards).

### 9.3 Loop page (`/loops/:id`)

From top to bottom:

1. **Header.** `L-12` · title · status pill · owner bot (with "Hand off" for a person) · helpers.
2. **Asked by.** Requester, date, the quoted request (`origin_excerpt`) linking to the chat message or
   card it came from, and the bot's one-line "why".
3. **Goal and context.** The goal in large text. If the goal was changed, "Goal changed by <bot> on
   <date>" with the old text on tap.
4. **Needs you.** Open decisions (the existing decision panel) and linked cards that need a person,
   each with its action. Hidden when empty.
5. **Cards.** Linked cards grouped Needs you / Working / Queued / Done / Cancelled, each with
   `<CardNumber>`, title, live status (via the existing `objective_updated` WebSocket broadcast), PR
   link and merged state. Inherited children are indented under their parent.
6. **Timeline.** Newest first. Each item: actor, time, text; card, decision and PR items link to
   them. Mirrored card moves are grouped ("3 cards moved to done") so updates stay readable.

### 9.4 Review view

When the loop is in `review`, the page opens on a review panel above everything else:

| Left: the goal | Right: what was done |
|---|---|
| Goal (and the original goal if it changed) | The bot's completion summary |
| The original request | Each outcome line with its evidence links |
| | Linked cards: N done, N cancelled (with their final summaries one tap away) |
| | PRs: merged / not merged, from GitHub |

Buttons: **Close loop** and **Send back** (note box). Warnings shown above the buttons when they apply:
an unmerged PR, a cancelled card, a goal change, an outcome line without evidence.

### 9.5 Decisions and cards

- Needs You stack, decision log and bot chat decision lines: "Loop L-12 …" chip linking to the loop.
- Card page and board card: "Part of loop" chip.
- The chat's "Started L-12 …" line renders as a link card.

## 10. Permissions and workspace scoping

### 10.1 Reading

- A loop is in ONE workspace. Reads use the same membership rule as the board (`visibilityClause`):
  a member of the workspace sees its loops; a member limited to their own cards sees loops they asked
  for or that link a card they can see. A loop outside the caller's view is a 404, never a 403, so its
  existence does not leak.
- Linked cards on the loop page are filtered by the same card visibility; a hidden card is shown as a
  count ("2 cards you cannot open"), not by title.
- Agent keys: `board:read` and the key's workspace allowlist (no allowlist = refused, as for memory
  search).
- A bot (chat, wake, key) sees loops in workspaces `botMayUseWorkspace` allows, intersected with the
  person it acts for.

### 10.2 Closing

Close, send back, drop and reopen: a person signed in in the browser (cookie, `isOwnerBrowserSession`
style), who is an admin of the workspace or the person who asked. Never an agent key, never a bot, never
a delegated grant. Each is an `activity_log` row (`metadata.kind = 'loop_closed'` etc.) plus the loop
event.

### 10.3 Bot writes

- Only the owner bot changes the loop (helpers, handoff, complete, moving or unlinking any card). Since obj 902860 a
  helper also files new cards into the loop and links cards that are its own, and unlinks only a card it linked
  itself. Being a helper opens no workspace, tool, secret or connector.
- The acting bot is derived by the server (§5.1); a connector key must name it with `as_bot`, which
  is checked, never trusted.
- Every write checks: the bot is installed and enabled, `botMayUseWorkspace(slug, loop.workspace)`,
  and the person it acts for is a member of that workspace.
- Handoff target: same checks for the new bot.
- Bot Full access is not consulted and gives nothing extra here. Loops grant no tool, key, merge or
  deploy right.

### 10.4 Untrusted text

`origin_excerpt`, updates and helper replies are written by people and bots. In a prompt
(`loopsPromptBlock`, wakes, a worker's loop line) they go inside an untrusted frame
(`frameUntrusted`, a new boundary in `docs/security/untrusted-content.md` + its test). Titles and
statuses are server data.

## 11. Notifications

Rule from obj 900677: notify only when a person must act and nothing else covers it.

| type key | default | when |
|---|---|---|
| `loops:review` | ON | A loop was marked complete and waits for sign-off. One per loop per review round. |
| `loops:stuck` | OFF | A loop became stuck. The feed and the owner's wake cover it; an install can turn it on. |
| decision raised on a loop | (existing) | The Needs You badge and stack already cover it; no second alert. |
| `loops:handoff` | OFF | Shown in the timeline. |

Both go in `NOTIFICATION_TYPES` (`notifier.ts`) with their reason. The bell links to the loop page.
The Loops nav badge is the always-on signal. Nothing is sent to chat, email or Telegram by default; the
Assistant Telegram nudge is removed (§2.A).

## 12. Migration and removal

### 12.1 Order

1. Build the new model, API and tools behind `loops_enabled = '0'` (cards 1–4).
2. Turn it on for Operation Kit Dev first, with the UI (cards 5–7).
3. Import (12.2), then remove the old features (card 9) in one PR, so there is never a time with
   both prompt blocks.

### 12.2 Existing data

| source | proposal |
|---|---|
| Each bot's `open-loops.md` | The import card writes a dry-run proposal per bot: the bot's open owned cards grouped by their top parent (each group = one proposed loop with its cards), plus the file's open lines matched to those groups by card number. Lines that name no card are listed, not imported. Operator approves the list in ONE decision; apply creates the loops with `origin_kind = import`, `origin_ref = import:<path>#L<n>`. |
| The operator `loops/` files | Not imported. They are personal to-dos with a "party", not bot-owned projects. The import card lists the open ones for Operator in the same decision, with "start a loop for this" as an option per line. |
| The "Knowledge base update" example | Created by the import card as the first loop, owned by Operation Kit Dev: 902177 + 902180–902191 + the calls-and-recordings card, requester Operator, origin = card 902177. |

The vault files are never edited or deleted. The event log keeps every old `note.open_loop` row.

**As built (card 902225, `docs/wiki/Loops-Import.md`).** `services/loops/import.ts` + CLI
`scripts/loops-import.ts` (dry run by default; `--raise` needs `loops_enabled = '1'`). Proposed loops are
numbered P1…, old operator to-dos M1…. A decision has at most four options and 700 characters of context,
so the ONE decision sits on a loop made for the import ("Move the old open-loops lists into loops", made
right after the Knowledge base update loop) whose timeline carries the full list: A = every P (plus M
numbers named in the note), B = every P and every M, an own answer = exactly the numbers it names, deny =
nothing. The decide route applies it (`maybeApplyLoopImport`) from a proposal frozen in `loop_import_runs`.
The calls-and-recordings card is found by title or named with `--calls-card`.

## 13. Implementation cards

Each card is one PR. "Needs" = must merge first. All are code in `operationkit`; none deploys.

| # | Card | Builds | Needs |
|---|---|---|---|
| 1 | **Loops data model and service** | §3 tables, `services/loops/` (create, link with inherit + `linkInheritedLoop` and its call-site guard test, helpers, handoff, complete with its refusals, close / send back / drop / reopen), `loop_events` append-only + guard test, `shared/loops.ts` with `loopDisplayStatus()` and its table test, settings | — |
| 2 | **Loops REST API, permissions and connector tools** | §5.1, §5.3 MCP tools, OpenAPI + `docs/api/README.md`, §10 in full (visibility, browser-only close, bot write checks, 404 not 403), agent-key guard, duplicate guard | 1 |
| 3 | **Decisions attach to loops** | §7: `decisions` table rebuild (nullable `objective_id`, `loop_id`, CHECK, triggers re-created), LEFT JOIN audit of every reader, `loop_id` on `POST /api/decisions` and `raise_decision`, loop-only apply + stale rule, needs-you chat posts skipped for loop cards | 1 |
| 4 | **Bot loop tools, prompt block and loop wakes** | §5.3 chat tools, `loop_id` on `create_objective` / `repo_session_start` / `message_bot`, `loopsPromptBlock` + `lib/loop-rules.ts`, §8.3 wakes on `bot_card_wakes.loop_id` with answers to the timeline, §5.2 worker read route + prompt line, untrusted boundary | 1, 2 |
| 5 | **Loop sweep and High Agency loop step** | §8.6 sweep (mirror, health, nudges), §8.5 brief changes, §5.2 High Agency wake routes + `internal-api-gate.card-session.test.ts`, §11 notification types | 1, 4 |
| 6 | **Loops UI: org feed, nav badge and bot Loops tab** | §9.1, §9.2, `/loops` out of `REMOVED_ROUTES`, app map regenerated (`npm run gen:app-map`), smoke evidence in `tests/smoke/loops-feed/` | 2 |
| 7 | **Loop page and review view** | §9.3, §9.4, §9.5 chips on card page, Needs You stack and decision log; "Link cards" for a person | 2, 3 |
| 8 | **Import existing loops (dry run + one decision)** | §12.2: proposal per bot, the one decision, apply, the Knowledge base update loop | 1, 3 |
| 9 | **Remove the old loops features** | §2.A and §2.B in full: delete `loops.ts`, Assistant nudge, `loop-closer-nudge.mjs` (+ disable its routine row), open-loops prompt / brief / digest / setting, derived open-loops note, backfill family, tests and docs; new `docs/wiki/Loops.md`; `CLAUDE.md` sections replaced by one "Loops" section | 4, 5, 8 |
| 10 | **Loop events in the event log** | `loop_events` ingester into the workspace memory file (new `loop.*` kinds in `MEMORY_EVENT_KINDS`), so memory search finds loop history | 1 |

Order: 1 → (2, 3, 10 in parallel) → 4 → (5, 6, 7 in parallel) → 8 → 9. Turn `loops_enabled` on after 6
and 7 merge and are deployed by Operator.

## 14. Open questions for Operator

None block card 1. Each card ships the proposed default.

1. **Who may close a loop?** Proposed: a workspace admin or the person who asked. Alternative: only
   install admins (you).
2. **Old operator loops.** Proposed: not imported; listed for you to pick from. Alternative: import
   every open one as a loop owned by one bot.
3. **Stuck threshold.** Proposed: 48 hours without progress. A shorter value surfaces more, sooner.
4. **Answers to chat.** Proposed: a wake on a loop card writes to the loop only. Alternative: also a
   one-line pointer in the bot chat ("Updated L-12").
