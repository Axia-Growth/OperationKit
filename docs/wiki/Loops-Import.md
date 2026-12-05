# Loops import: the old open-loops lists become loops (obj 902225)

Card 8 of [docs/design/LOOPS.md](../design/LOOPS.md) §12.2. It moves the open items of the bots' old
`open-loops.md` lists into the new loops model, once, with ONE decision from the person who asked
(Operator on this install). Nothing in the knowledge base is edited, moved or deleted: the files are only
read, and the event log keeps every old `note.open_loop` row.

## Run it

```bash
# 1. Dry run (writes nothing; works while loops are off):
docker exec command-center tsx /app/server/src/scripts/loops-import.ts --workspace operationkit
docker exec command-center tsx /app/server/src/scripts/loops-import.ts --workspace operationkit --json

# 2. Raise the one decision (needs settings.loops_enabled = '1', i.e. after cards 6 and 7 are deployed):
docker exec command-center tsx /app/server/src/scripts/loops-import.ts --workspace operationkit --calls-card <id|none> --raise
```

Options: `--owner <bot>` (owner of the import loop, default `operation-kit-dev`), `--requester <username>`
(default: the first admin), `--origin-card <id>` (default 902225, this card), `--old-loops <folder>`
(default `operator`), `--no-old-loops`. One run covers ONE workspace (one decision each), so a
workspace's list is never shown to another workspace's members.

## What the dry run proposes

Code: `app/server/src/services/loops/import.ts` (`buildImportProposal`).

- **Per bot** with `workspaces/<ws>/bots/<slug>/open-loops.md`: the bot's open owned cards (`cardOwnerBot`,
  status not done / cancelled) grouped by their top parent inside the workspace. Each group is one
  proposed loop, numbered **P1, P2, …**: title and goal from the top card (its `completion_goal`, else
  "Card #N is done: <title>"), its cards, and the file's open lines that name a card in that tree.
- **Open lines** are list items outside a section headed Closed / Done / Archive / Dropped. A `#N` is a
  card only when a card N exists in the workspace and it is not written as "PR #N" / "issue #N" /
  "public #N".
- Listed, never imported: lines that name no card, lines whose cards have no open group of that bot,
  lines already covered by a loop, and every line of a folder whose bot is not installed or may not
  work in the workspace.
- **Old operator to-dos** (`workspaces/operator/loops/*.md`, status not done): listed as **M1, M2, …**
  with "start a loop for this: answer M<n>". Read with a parser of its own: the old
  `services/loops.ts` list call rewrites files, and card 9 deletes that module.
- **Knowledge base update** (the design's example): 902177 + 902180–902191 (and the rest of 902177's
  subtree) + the calls-and-recordings card. That card is found by title (one card before 902177 whose
  title says call(s) and record/transcript); with none or several, `--raise` refuses until
  `--calls-card <id|none>` is given. Its cards are kept out of every P group.

## Raise: the one decision

`raiseLoopImport`, in one transaction:

1. The **Knowledge base update** loop FIRST: owner Operation Kit Dev, requester the person, origin
   `card:902177`. Re-runs reuse it (found by `origin_ref`).
2. A loop for the import itself, **"Move the old open-loops lists into loops"**, owned by `--owner`, whose
   timeline holds the full numbered P / M list (a decision briefing is capped at 700 characters of
   context, so the list cannot live in the decision).
3. ONE decision on that loop (loop-only, so it shows in Needs You with the loop chip):
   - **A** create every proposed loop; M numbers named in the note also start loops;
   - **B** create them and start a loop for every old to-do;
   - **own answer**: exactly the P / M numbers it names ("P1 P3 M2");
   - **deny**: nothing more is created.
4. A `loop_import_runs` row freezes the proposal, so the apply makes exactly what was shown. A second
   `--raise` while the decision is open returns the same run.

## Apply

`POST /api/decisions/:id/decide` calls `maybeApplyLoopImport` before the normal apply path. It creates
the chosen loops (actor `system:loops-import`, owner = the bot whose list it came from, requester = the
run's requester, `origin_kind = import`, `origin_ref = import:<path>#L<n>` of the first matched line,
`origin_excerpt` = that line), linking each group's cards (children come along). A card that joined a
loop since the dry run is left where it is and reported. The result is written on the import loop and as
the decision's outcome (`recorded`, or `failed` when loops were switched off after the raise). It runs once
per run. Nobody is woken: a loop-only decision does not enqueue a card wake.

Tests: `app/server/src/services/loops/import.test.ts`.
