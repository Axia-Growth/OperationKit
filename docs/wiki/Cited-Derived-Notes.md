# Cited, derived vault notes (obj 902187)

A bot's journal and profile used to be summaries that were written once and then trusted. This card
makes them **views over the event log** (`docs/wiki/Event-Log-Store.md`): every line cites the card,
event, session, call or decision it came from, a checker marks lines the log has moved past, and the
server's journal lines can be rebuilt from the log.

**Since obj 902226** the derived open-loops list this card also built is gone: loops live in the database
(see [Loops.md](Loops.md)). An old `open-loops.md` in a bot folder is history and is never read or written. Design:
`docs/design/EVENT-LOG-MEMORY.md` §10 (and §13 steps 3 and 5). This page is what was built.

**Off by default, two switches, read at point of use:**

| Setting | Default | What it turns on |
|---|---|---|
| `memory_cite_marks` | off (`'1'` = on) | §13 step 3: the bot-memory prompt block shows a mark next to each line that may be stale. The files are not changed. |
| `memory_derived_notes_bots` | no row = no bot (comma-separated chat slugs) | §13 step 5: `rebuildBotNotes` may write that bot's server journal lines. |

Nothing here changes where the knowledge base lives (`vault_path`), moves a vault file, or deletes a line
a person or a bot wrote.

## The citation format

`app/shared/memory-cite.ts` holds the one parser (`parseCites`) and formatter (`formatCite`):

```
[src: <ref>[ · <ref>…] · <time>]
ref  = card #<id> | ev [r|p]<id> | session <sid> | call [r]<id>[@hh:mm:ss] | decision <id> | pr <n>
time = YYYY-MM-DD HH:MMZ (UTC)
```

plus `[src: none]` (looked, found no source). `ev 12` is the workspace file, `ev r12` the restricted-call file,
`ev p12` the reader's own chat file. The search tool's hits already carry a ready-made `cite` in this format.

## Checking a note: `verifyNoteCites`

`services/memory-log/cite-verify.ts`. No model, no writes, one read-only handle per memory file, so a cite
can only resolve inside the workspace it is checked against. Each fact line (a list item, with its
continuation lines; `factLines: 'all'` adds plain paragraphs for knowledge pages) gets one mark:

| Mark | Rule |
|---|---|
| `ok` | every cite resolves in this workspace's log, and nothing newer |
| `newer` | a cited card or decision has events after the cite time: `⟨newer: card #902150 is done since 2026-12-04, 2 newer events⟩` |
| `missing` | a cite does not resolve here (wrong id, another workspace's card, an unreadable part) |
| `uncited` | no cite, or `[src: none]` |
| `unchecked` | every cite points at a file this reader may not open (a restricted call, another person's chats); never reported as `missing`, which would leak whether it exists |

"After the cite time" = after the later of the cite's minute and the newest event the line cites, for the
kinds that mean a card moved on (`CARD_CHANGE_KINDS`: status, verdict, PR, deleted, moved, blocker, secret
request, session end, decision raised/decided/applied/withdrawn, CI, deploy) or a decision moved on.

`resolveCiteRef(workspace, ref)` turns one ref back into its source row(s): the event itself, or the newest
event of the card / session / decision / PR, or the call. That is how a bot or a test goes from a note line to
the source event.

## Marks in the prompt

`services/memory-log/note-marks.ts`. With `memory_cite_marks = '1'`, `botMemoryPromptBlock` (profile,
journal) passes each file through `verifyNoteCites` and frames the ANNOTATED copy; the rules then say a
marked line is a lead, not a fact, to check the card or the log before repeating it, to cite every new line,
and never to write a mark into a file. A root-level `bots/<slug>/` folder has no workspace log and gets no marks.
`contentForKbWrite` strips marks (`stripCiteMarks`) from a bot memory file before the scrubber, so a bot that
writes its prompt copy back stores none.

## Derived notes: `services/memory-log/derived-notes.ts`

Deterministic: the same log, card list and `now` give the same bytes. The only inputs from outside the log are
WHICH cards the bot owns (`cardIdsOwnedByBot`, the one ownership rule) and a card title used only as a label
when no event carries one (`meta.title_snapshot` / `meta.title` win).

**journal.md.** One cited line per finished card (`card.status` → done/cancelled), merged PR (`card.pr` →
merged) and decided decision of the bot's cards: `- 2026-12-04 08:05Z: #902150 <title> done. [src: card #902150 · ev 12 · 2026-12-04 08:05Z]`.
`mergeJournal` inserts new lines in date order (newest first), does not re-add an event that already sits in
`journal-archive/`, rewrites a server line whose words were changed (a line that cites exactly one server event
and starts with that event's own time), and leaves every other line, the bot's included, as written.

**profile.md** is not generated (lasting rules are judgement); it is checked only.

## Rebuilding

`rebuildBotNotes` (pure, seams for the write helpers) and `rebuildBotNotesFor(slug, workspace)`
(`services/memory-log/rebuild-notes.ts`, gathers the owned cards, titles and bot name from the board). Writes only when the bot is on `memory_derived_notes_bots` and not `dryRun`; only in the bot's
folder (`findBotMemoryDir`) when that folder is inside the requested workspace (`wrong_workspace` otherwise);
never through a symlink (`unsafe_path`, the journal roll-over's `safeToWrite`); through the bot-memory scrubber
first (`not_redactable` refuses); atomic writes, then `noteKbChanged`. Unchanged files are not rewritten.

CLI (dry run by default, prints the journal):

```bash
tsx app/server/src/scripts/memory-rebuild-notes.ts --workspace operationkit --bot operation-kit-dev
tsx app/server/src/scripts/memory-rebuild-notes.ts --workspace operationkit --bot operation-kit-dev --apply
```

The nightly pointer pass (card 902188, `docs/wiki/Nightly-Pointer-Pass.md`, off by default) calls the same
`rebuildBotNotes` incrementally from a per-bot cursor, and this full rebuild for recovery. The one-time cite backfill
of existing lines is card 902189, and the chat-bot `rebuild_note` / `memory_search` tools are follow-ups.

## Tests

`services/memory-log/derived-notes.test.ts`: a fixture event log (temp `CC_MEMORY_DIR`) and a temp knowledge
base. Cite round-trip for every ref kind; every derived journal line cited and resolving to its source event;
no line for a card that only moved or has no rows; new events mark a stale line `newer` and a rebuild adds the
journal lines; same log = same bytes; the workspace wall (`missing` for another workspace's card) and
`unchecked` restricted cites; writes off by default, kept hand-written text, an old `open-loops.md` never
touched, healed server lines, archived events not re-added, refused other-workspace folder and symlink; prompt
marks on/off and marks stripped on save.
