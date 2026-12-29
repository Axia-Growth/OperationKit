/**
 * Multiplayer agents — Private + Team (obj 903016, phase 1 of
 * `workspaces/operationkit/prds/multiplayer-agents-spec.md` §4).
 *
 * Additive only: CREATE TABLE IF NOT EXISTS + guarded ALTER, so a second boot
 * issues no DDL (db/boot-idempotency.test.ts). Nothing reads these tables while
 * `settings.multiplayer_agents_enabled` is not '1' (services/agent-chat/agent-access.ts).
 *
 *   agent_chat_bot_meta     one row per agent: private|team, the ONE owner, the
 *                           approval policy, the (later) identity user.
 *   agent_chat_bot_members  who may use a Team agent and at what level. The owner
 *                           is never a member row. A Private agent has none.
 *   agent_audit_log         append-only "who asked for what / who changed what"
 *                           per agent. Never updated, never holds a secret value.
 *   agent_chat_messages.sender_* / via*   who actually sent each message (§4.2).
 *                           `user_id` keeps meaning "owner of the lane".
 *   agent_chat_threads.hidden_from_team   reserved (§4.3), default 0 = visible.
 *   trg_agent_meta_user_delete_v3   keeps a user delete working and audited (see below).
 *   agent_chat_team_reads   per-person read marks on Team agent threads (phase 4).
 */
import type Database from 'better-sqlite3'
import { runOnce } from '../table-rebuild.js'

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === column)
}

function addColumn(db: Database.Database, table: string, column: string, ddl: string): void {
  if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
}

export const USER_DELETE_TRIGGER_V3_MARKER = 'agent_meta_user_delete_trigger_v3'
export const SENDER_BACKFILL_MARKER = 'agent_chat_messages_sender_backfill_v1'

/** Must run after initAgentChatSchema (it alters agent_chat_messages / agent_chat_threads). */
export function initAgentMultiplayerSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_chat_bot_meta (
      slug TEXT PRIMARY KEY,
      visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','team')),
      owner_user_id INTEGER NOT NULL REFERENCES users(id),
      identity_user_id INTEGER REFERENCES users(id),
      approval_policy TEXT NOT NULL DEFAULT 'any_member' CHECK (approval_policy IN ('any_member','owner','named')),
      promoted_at TEXT,
      promoted_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS agent_chat_bot_members (
      slug TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      level TEXT NOT NULL CHECK (level IN ('viewer','member','manager')),
      can_approve INTEGER NOT NULL DEFAULT 1,
      granted_by INTEGER,
      granted_at TEXT NOT NULL DEFAULT (datetime('now')),
      revoked_at TEXT,
      PRIMARY KEY (slug, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_chat_bot_members_user ON agent_chat_bot_members(user_id);

    CREATE TABLE IF NOT EXISTS agent_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL DEFAULT (datetime('now')),
      agent_slug TEXT NOT NULL,
      workspace TEXT,
      actor_user_id INTEGER,
      actor_kind TEXT NOT NULL,
      acting_for_user_id INTEGER,
      via TEXT,
      via_key_id INTEGER,
      via_client_id TEXT,
      event TEXT NOT NULL,
      thread_id INTEGER,
      message_id INTEGER,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_audit_agent ON agent_audit_log(agent_slug, id);

    -- phase 4 (obj 903028, spec §6.2): per-person read marks on a Team agent's
    -- threads. A teammate reads threads other people started, so the thread row's
    -- own last_read_message_id (one person's) cannot carry it.
    CREATE TABLE IF NOT EXISTS agent_chat_team_reads (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      thread_id INTEGER NOT NULL,
      last_read_message_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, thread_id)
    );
  `)

  // A user delete must work exactly as before this file existed (review of PR
  // 1210, card #903025). `owner_user_id` / `identity_user_id` reference users(id)
  // with no delete rule, and an install that already booted the first version of
  // this table keeps that constraint (CREATE TABLE IF NOT EXISTS changes nothing),
  // so the fix is a BEFORE DELETE trigger, not a table rebuild. It runs inside the
  // DELETE statement, before the foreign key check at its end, on every delete
  // path, flag on or off. The spec is silent on a deleted owner, so:
  //   1. the deleted person's member rows go (also ON DELETE CASCADE);
  //   2. each agent they owned passes to the first remaining install admin, who
  //      then drops their own member row on it (the owner is never a member row);
  //   3. with no admin left, the agent's row and its member rows go; the row is
  //      re-created lazily on first read from chat history (agent-access.ts);
  //   4. an agent identity pointing at them is cleared;
  //   5. agent_audit_log keeps every row (no foreign key, history stays), and
  //      the trigger WRITES one row per change it makes (review of PR 1211, card
  //      #903029): `member_removed` per member row, `owner_transferred` per owned
  //      agent ({from, to, reason}; `to` null = no admin left, the row goes), so
  //      an owner change is never silent.
  // The sender_* / via_* columns on agent_chat_messages carry no foreign key.
  // The deleted person's own chat rows stay keyed to their user id: no read path
  // shows another person's lane of a Private agent, so the admin who inherits it
  // owns its settings, not that person's chats (agent-access.ts).
  //
  // v2 replaced the first trigger (which wrote no audit rows); v3 audits only
  // LIVE member rows (a revoked row was already audited when it was removed,
  // card #903031 F5). CREATE ... IF NOT EXISTS keeps a second boot DDL-free; the
  // older ones are dropped once.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_agent_meta_user_delete_v3 BEFORE DELETE ON users
    BEGIN
      INSERT INTO agent_audit_log (agent_slug, actor_kind, event, detail)
        SELECT slug, 'system', 'member_removed', json_object('user_id', OLD.id, 'reason', 'user_deleted')
          FROM agent_chat_bot_members WHERE user_id = OLD.id AND revoked_at IS NULL;
      INSERT INTO agent_audit_log (agent_slug, actor_kind, event, detail)
        SELECT slug, 'system', 'owner_transferred',
               json_object('from', OLD.id,
                           'to', (SELECT id FROM users WHERE role = 'admin' AND id != OLD.id ORDER BY id LIMIT 1),
                           'reason', 'user_deleted')
          FROM agent_chat_bot_meta WHERE owner_user_id = OLD.id;
      DELETE FROM agent_chat_bot_members WHERE user_id = OLD.id;
      DELETE FROM agent_chat_bot_members
       WHERE user_id = (SELECT id FROM users WHERE role = 'admin' AND id != OLD.id ORDER BY id LIMIT 1)
         AND slug IN (SELECT slug FROM agent_chat_bot_meta WHERE owner_user_id = OLD.id);
      UPDATE agent_chat_bot_meta
         SET owner_user_id = (SELECT id FROM users WHERE role = 'admin' AND id != OLD.id ORDER BY id LIMIT 1)
       WHERE owner_user_id = OLD.id
         AND EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND id != OLD.id);
      DELETE FROM agent_chat_bot_members
       WHERE slug IN (SELECT slug FROM agent_chat_bot_meta WHERE owner_user_id = OLD.id);
      DELETE FROM agent_chat_bot_meta WHERE owner_user_id = OLD.id;
      UPDATE agent_chat_bot_meta SET identity_user_id = NULL WHERE identity_user_id = OLD.id;
    END;
  `)
  runOnce(db, USER_DELETE_TRIGGER_V3_MARKER, () => {
    db.exec('DROP TRIGGER IF EXISTS trg_agent_meta_user_delete')
    db.exec('DROP TRIGGER IF EXISTS trg_agent_meta_user_delete_v2')
  })

  addColumn(db, 'agent_chat_messages', 'sender_user_id', 'INTEGER')
  addColumn(db, 'agent_chat_messages', 'sender_kind', 'TEXT')
  addColumn(db, 'agent_chat_messages', 'sender_label', 'TEXT')
  addColumn(db, 'agent_chat_messages', 'via', 'TEXT')
  addColumn(db, 'agent_chat_messages', 'via_key_id', 'INTEGER')
  addColumn(db, 'agent_chat_messages', 'via_client_id', 'TEXT')
  // phase 5 (spec §8): who approved a Team agent's draft (NULL = its own author sent it, as before).
  addColumn(db, 'agent_chat_drafts', 'approved_by', 'INTEGER')
  addColumn(db, 'agent_chat_threads', 'hidden_from_team', 'INTEGER NOT NULL DEFAULT 0')
  // phase 6 (spec §4.4): a Team agent's own identity is a `users` row with kind 'agent'
  // (never signs in, never listed as a person), so its Gmail / GitHub / owned secrets
  // reuse the per-user tables unchanged. `identity_email` = the mailbox the owner
  // said the agent uses; the Google callback refuses any other account.
  addColumn(db, 'users', 'kind', "TEXT NOT NULL DEFAULT 'person'")
  addColumn(db, 'users', 'agent_slug', 'TEXT')
  addColumn(db, 'agent_chat_bot_meta', 'identity_email', 'TEXT')
  // Phase 8 (spec §4.4): a GitHub App identity (token_type 'app'). token_encrypted then holds
  // the encrypted private key; the app id and its installation are kept beside it.
  addColumn(db, 'user_github_tokens', 'app_id', 'TEXT')
  addColumn(db, 'user_github_tokens', 'installation_id', 'TEXT')

  // §4.2 backfill: every person message written before this change was typed by
  // the lane's own person in the web app. Once per DB.
  runOnce(db, SENDER_BACKFILL_MARKER, () => {
    db.prepare(
      `UPDATE agent_chat_messages SET sender_user_id = user_id, sender_kind = 'person', via = 'web'
        WHERE role = 'user' AND sender_kind IS NULL`,
    ).run()
  })
}
