# Event-log privacy: who sees calls, purges, forgetting and retention (obj 902185)

Client and prospect calls carry other people's words. This page is what card 902185 built for
`docs/design/EVENT-LOG-MEMORY.md` §12 on top of the store (`Event-Log-Store.md`), call ingest
(`Call-Ingest.md`) and memory search (`Memory-Search.md`). Nothing here changes a live `vault_path`,
and nothing deploys or turns a feature on.

## Who may read a call

The memory FILE is the wall. A workspace's calls live in `memory/<ws>.db`; a call marked
`restricted` lives, whole (row, turns, links, header event), in `memory/<ws>.restricted.db`.

| Caller | Workspace-visible client / prospect calls | Restricted calls |
|---|---|---|
| Admin signed in in the browser | yes, any workspace | yes |
| Admin with a Bearer token or an agent key | yes | **no** |
| Member with `all` card visibility | their workspaces | no |
| Member limited to own cards | their workspaces (search / read; **no SQL**) | no |
| Agent key / MCP | the key's workspaces ∩ its user's | no |
| Card worker (internal mirror) | only calls linked to its own card (unless `memory_worker_scope='workspace'`) | **never** |
| Chat bot (`memoryAccessForBot`, for the follow-up `memory` tool) | only when `botMayUseWorkspace` AND its person is a member; rows as that person | only a bot on `settings.memory_restricted_call_bots:<ws>` (comma list of slugs) |

Constrained SQL runs on `<ws>.db` only and never opens the restricted file, so a query cannot
name a restricted turn. Proof: `routes/memory-privacy.test.ts` (plain search, raw FTS syntax,
reads by id, SQL, MCP, worker mirror, Bearer vs. cookie admin).

Which file a NEW call goes to: the stricter of the caller's `visibility` and
`memory_call_visibility[:<ws>]:<meeting type>` (default `workspace` for all types, §15 Q1).

## Moving a call between files

`POST /api/memory/privacy/calls/:callId/visibility {workspace, visibility}` (admin in the browser)
appends the call to the other file, then purges it from this one (reason `visibility_change`); a
failed purge purges the new copy again, so the call is never in both files or in neither.
`POST /api/memory/privacy/visibility-policy {workspace, dry_run?}` moves every stored call whose
type the workspace setting now marks restricted. It only tightens.

## How a purge really removes data

`services/memory-log/purge.ts` is the only code allowed to delete log rows (the writer guard test
lists it in `DELETE_ALLOWED`). One purge:

1. writes a `memory_purge_ledger` row in the MAIN database: the file, the reason, the operations
   by an HMAC of each row uid / retention cut-off / HMAC of an attendee (key: `memory-purge.key`
   next to the database, 0600, created on first use) — never the removed content and never a uid
   in clear (a Granola uid can carry a name). The same row is appended to
   `memory-purge-ledger.jsonl`: a restore of an OLDER main database puts the missing rows back
   from it on the next open (`syncPurgeJournal`), and `install/backup.sh restore` keeps the current
   key and journal;
2. in ONE transaction on the file's writer (`secure_delete` is on for every memory handle):
   grants in `purge_grants`, then deletes dependents first (`entity_refs` when it exists, digests
   that cite the rows, `call_links`, `call_segments`), then `events` / `calls` (FTS entries go with
   them by trigger), writes the `purges` row (counts + `content_sha256`) and a `memory.purged`
   event (no content), moves the file's ledger cursor, and empties `purge_grants`;
3. then `optimize` on both FTS indexes and `wal_checkpoint(TRUNCATE)` (`optimizeMemoryFts`).

The test reads the raw file and its WAL after a purge and finds none of the removed words.
Without `secure_delete` + optimize they stay in the file (checked while building this).

A call that only loses some turns is **rewritten**: purged whole and appended again without those
turns or that attendee, in the same transaction, keeping its uid (a re-import is still a
duplicate). Its row id changes, so an old cite to it reads as `missing`.

A purge for a person, a secret leak or a legal reason also writes a **tombstone** per removed row
(`purged_uids`, keyed hash): `appendEvents` / `appendCall` skip that uid, so a transcript backfill
or a Granola re-poll never writes the forgotten row back. Retention and visibility moves leave no
tombstone. **Copies** of a removed call's words elsewhere in the file (a worker's `memory_read`
result, a pasted quote; 8-word phrase match on the first and last words of each turn) are deleted in
the same purge by forget-a-person, forget-a-company and a move to restricted. If the FTS optimize or
WAL truncate does not finish (a busy reader), the ledger row says `cleanup_pending` and the next open
of the file redoes it before anything is read.

Reasons: `retention`, `person_request`, `secret_leak`, `workspace_removed`, `legal`,
`visibility_change` (memory-file schema v3 rebuilt the `purges` CHECK and added `ledger_id`; v4 adds the `purged_uids` tombstones).

## Forgetting

All admin-in-the-browser (cookie), never a key or a card token; every one takes `dry_run: true`
and answers per-file counts first.

| Route | Removes |
|---|---|
| `POST /api/memory/privacy/forget-person {workspace, name?, email?}` | every turn they spoke (by name or speaker label), every turn that names them or their address, their attendee entry; a title naming them becomes "Call on <date> (title removed on request)". Both files. |
| `POST /api/memory/privacy/forget-company {workspace, company}` | whole calls whose company / company key / a later `recompany` matches, or (for a domain) with an attendee at that domain. Both files. |
| `POST /api/memory/privacy/forget-my-messages {bot?, before?}` | the signed-in person's OWN bot-chat rows in `memory/people/<id>.db`. Clearing a chat is not forgetting it. |
| `GET /api/memory/privacy/purges?workspace=` | the purge records and ledger rows (counts, hashes; admins) |

Summaries never name the person or the company ("forget a person (matched by an email address)").

## Retention

`GET|PUT /api/memory/privacy/retention` (PUT: admin in the browser; each change is a
`setting_changes` row), `POST /api/memory/privacy/retention/run {dry_run?}`.

| Setting | Data | Default |
|---|---|---|
| `memory_retention_days:events` | board, session, chat, decision, approval events | keep forever |
| `memory_retention_days:tool_results` | `session.tool_result`, `chat.tool` | keep forever |
| `memory_retention_days:call_internal` / `call_client` / `call_prospect` | calls of that type | keep forever |

A call of type `unknown` follows the SHORTER of the client and prospect settings. `memory.purged`
records are never retained away. The nightly pass (`startMemoryRetention`, host only, after
03:00 UTC, once a day) does nothing while every setting is empty.

## Backups and restore

- Every memory file stores the last ledger row applied to it (`ingest_cursors` source
  `purge_ledger`). The first open of a file in a process (store open hook) replays every newer
  ledger row before anyone reads it, so a file restored from an older backup loses what was
  purged since. Only newer rows are replayed: the cursor travels inside the backup.
- `install/backup.sh` keeps `memory.tar.gz` for `MEMORY_BACKUP_KEEP_DAYS` (client.conf, default 30):
  an older local folder loses it (`memory=expired` in its MANIFEST); off the server it goes in its
  own restic snapshot (tag `operationkit-memory`, `forget --keep-within <N>d`, data pruned on the
  Sunday repack). A folder restored without memory keeps the install's current memory files.
  Off-site folder snapshots taken BEFORE this change still hold `memory.tar.gz` until they age out
  (up to `BACKUP_KEEP_MONTHLY` months) unless an operator runs
  `restic rewrite --exclude memory.tar.gz` on them.

## Card moves and workspace merges

- `PUT /api/objectives/:id` that changes the workspace writes a `card.moved` event into BOTH files
  (when `memory_log_enabled`). History stays in the file it was written in; new events go to the
  new file. `GET /api/memory/cards/:id/timeline` (first page) also reads the old workspace's file,
  only when the caller may read that workspace and see the card there (`also_read`, and every
  event carries `workspace`). A card worker reads its own workspace only.
- `scripts/workspace-merge.ts --apply` now also folds the memory (unless `--skip-memory`): backs
  the memory folder up into `--backup-dir`, appends the old files' rows into the new ones (new
  uids `merge:<from>:<uid>`, `meta.from`, supersedes and call ids mapped), then purges the old
  files with reason `workspace_removed`.

## Transcripts never leave the log

`services/memory-log/transcript-guard.ts`: `findCallQuotes(ws, text)` finds a line that repeats 8+
words of a client / prospect / unknown-type call turn of that workspace (workspace or restricted
file, FTS phrase query). `rebuildBotNotes` (the derived journal lines, the vault notes that
knowledge sync carries) replaces such a line with a notice and reports `withheld`. A note points
at a call with a cite; it never quotes it. Purge logging carries counts only (a test spies on the
console). Test fixtures are synthetic (`.example` domains, invented names).

## Code and tests

`services/memory-log/{purge,privacy,retention,transcript-guard}.ts`, `routes/memory-privacy.ts`,
`db/schema/memory-purge-ledger.ts`, access in `services/memory-log/access.ts`
(`cardGateForPerson`, `memoryAccessForBot`, `restrictedCallBots`). Tests:
`services/memory-log/purge.test.ts`, `routes/memory-privacy.test.ts`,
`install/test/backup-wal-restore-test.sh`, `install/test/b2-setup-test.sh`.
