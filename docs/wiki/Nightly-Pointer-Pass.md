# Nightly pointer pass over the event log (obj 902188)

The old way to keep memory notes current is a model session that reads a folder and re-summarizes it every
night. This pass does the bot memory notes instead, with no model: it reads only the event-log rows that are new
since the last run and turns them into cited pointer lines. Design: `docs/design/EVENT-LOG-MEMORY.md` §11. Code:
`app/server/src/services/memory-log/consolidate.ts`.

**Off by default.** Nothing runs unless an admin sets it, and nothing is enabled on a live install by this change.

| Setting | Default | What it does |
|---|---|---|
| `memory_consolidate_enabled` | off (`'1'` = on; env `CC_MEMORY_CONSOLIDATE_ENABLED` wins) | The host-only timer (every 10 min) runs the pass once per UTC day. |
| `memory_consolidate_hour` | `3` | UTC hour from which the nightly run may fire. |
| `memory_derived_notes_bots` | no row = no bot | The bots whose notes the pass may write (the same switch as the derived notes, obj 902187). |

It never changes where the knowledge base lives (`vault_path`), never starts, stops or edits a routine, and never
reads a restricted or person memory file.

## What one run does, per bot

1. Finds the bot's folder (`workspaces/<ws>/bots/<slug>/`) and reads its cursor in the main DB
   (`memory_sync_cursors`: one row per workspace + bot, `through_event_id`).
2. Reads only `events` rows of that workspace's memory file with `id > through_event_id`, in batches of 5,000
   (ids and card ids only). Rows for cards the bot does not own are counted and skipped.
3. **Journal:** one cited line per new finished card, merged PR, decided decision and linked call of the bot's
   cards in that window (`deriveJournalLines` with `afterEventId` / `throughEventId`).
4. Moves the cursor to the last event read, only after the writes succeeded. A failure leaves the cursor and
   records `last_error`; the next run redoes the window.

Then, when `memory_index_enabled` is on, it catches the index up so the day digest (§9) exists.

## Dedupe: each fact is said once

Two events state the same fact when they are the same status run (consecutive status events with the same `to`),
the same PR merged, the same decision choice, or the same call linked. The line goes to the event the log stored
**first** (lowest id). That rule does not depend on when the pass runs, so a late, older copy (a backfill) or a
second source reporting the same "done" never adds a line, and an incremental run and a full rebuild agree. A card
that is reopened and finished again is a new run, so it does get a second line. An event whose line is already in
the journal (or in `journal-archive/`) is not added again, so re-running a window after a crash adds nothing.

## Privacy (§12)

A call is written as a pointer only: `client call 12 linked to #902160 <card title>. [src: card #902160 · call 12 · ev 88 · …]`.
Never its title, company, attendees or a word of the transcript. Restricted calls live in the restricted file,
which this pass never opens.

## Full rebuild (recovery)

`mode: 'rebuild'` rebuilds both notes from the whole log (heals a reworded server line, re-derives every loop) and
puts the cursor at the end of the log. The pass also uses it on a bot's first run (`first_run`) and when the log is
shorter than the cursor (`log_behind_cursor`: a restored or purged file). The nightly run is always incremental.

```bash
tsx app/server/src/scripts/memory-consolidate.ts                                        # dry run, every enabled bot
tsx app/server/src/scripts/memory-consolidate.ts --bot operation-kit-dev --apply        # incremental from the cursor
tsx app/server/src/scripts/memory-consolidate.ts --bot operation-kit-dev --rebuild --apply   # full rebuild
tsx app/server/src/scripts/memory-consolidate.ts --inventory                            # old re-summarizers (read only)
```

## Retiring the old re-summarizing routines

No routine named "knowledge-sync" is in this repo; it is a row on the live install. `--inventory`
(`inventoryResummarizingRoutines`) lists the routines whose name, brief or script look like a knowledge
re-summarizer (knowledge/kb/vault sync, consolidation, re-summarize, daily retro, Granola content intake). It only
reads the `routines` table and prints the matched words, never the brief. Pausing any of them is the owner's call
(§15 item 4: after the pass has run a week in shadow), made on card 902188 and done on the Jobs page.

## Not built here (follow-ups)

- §11 step 2: writing `verifyNoteCites` marks to a `.memory/marks.json` sidecar (marks exist in the prompt today,
  behind `memory_cite_marks`), and checking cited knowledge pages touched in the last 30 days.
- §11 step 5: the capped model re-check of `newer` lines a bot keeps repeating (`memory_recheck_max_per_night`).

## Tests

`services/memory-log/consolidate.test.ts`: N historical events + K new ones, the second run reads exactly K and the
journal equals a full rebuild over the whole log; batches; nothing new = nothing written; noise on other cards adds
nothing; duplicate uid, same-fact events from other sources, a late older copy and a re-run window add no
line, a reopened-and-finished card does; rebuild heals a reworded line and is not the nightly default; log behind
cursor; dry run writes nothing; an old `open-loops.md` is never read or written; a client call is a pointer
with no title, company, attendee or transcript, and a restricted call is not read; off by default, one nightly run
per UTC day; the inventory reads and changes no routine.
