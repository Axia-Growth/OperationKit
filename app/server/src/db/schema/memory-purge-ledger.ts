/**
 * The purge ledger for the event-log memory files (obj 902185,
 * docs/design/EVENT-LOG-MEMORY.md §12 "How a purge really removes data" and
 * "Backups"). Additive CREATE TABLE only; no existing table is altered.
 *
 * Every purge of a memory file is ALSO written here, in the MAIN database, so a
 * memory file restored from an older backup can have every purge since that
 * backup applied again before anyone reads it (`replayPurgeLedger` in
 * services/memory-log/purge.ts). The ledger names rows only by their uid (or by
 * the retention cut-off), and attendees only by a hash; it never holds the
 * content that was removed.
 *
 *   jid           the row's id in the journal file next to the database
 *                 (`memory-purge-ledger.jsonl`, purge.ts): a restore of an OLDER main database
 *                 never rolls the journal back, so its rows are put back here on the next open
 *   file          workspace:<ws> | restricted:<ws> | person:<user id>
 *   reason        retention | person_request | secret_leak | workspace_removed | legal | visibility_change
 *   ops           JSON list of operations (purge.ts `PurgeOp`): delete {events_h, calls_h}, rewrite_call
 *                 {call_h, drop_seqs, drop_attendees}, retention {criteria}, everything. Every uid and
 *                 attendee is an HMAC with the install's purge key (memory-purge.key), never in clear
 *   status        pending (being applied) | applied | failed (nothing was removed; never replayed)
 *   error         a failure reason, or `cleanup_pending` (rows removed, FTS optimize / WAL truncate
 *                 still to redo; the next open of the file does it)
 *   rows_removed  rows the live purge removed
 *   content_sha256 hash of what was removed, never the content
 */
import type Database from 'better-sqlite3'

export function initMemoryPurgeLedgerSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_purge_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jid TEXT UNIQUE,
      file TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN ('retention', 'person_request', 'secret_leak', 'workspace_removed', 'legal', 'visibility_change')),
      ops TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      requested_by TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'applied', 'failed')),
      rows_removed INTEGER NOT NULL DEFAULT 0,
      content_sha256 TEXT,
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      applied_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_memory_purge_ledger_file ON memory_purge_ledger(file, id);
  `)
}
