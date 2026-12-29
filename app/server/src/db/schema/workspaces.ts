/**
 * Workspaces, integrations, gmail/granola/contacts — extracted from db/index.ts
 * (behavior frozen). Additive CREATE TABLE + seed + column ALTERs only.
 */
import type Database from 'better-sqlite3'

export function initWorkspacesSchema(db: Database.Database): void {
  // Workspaces: promoted from the hard-coded `Workspace` literal union to a
  // real table so new businesses can be added without touching code.
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      short_label TEXT,
      badge_color TEXT,
      vault_path TEXT,
      doc_read_roots TEXT NOT NULL DEFAULT '[]',
      doc_write_roots TEXT NOT NULL DEFAULT '[]',
      default_agent_pool TEXT NOT NULL DEFAULT '[]',
      archived INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)
  // obj 900667: a workspace folded into another by `workspace-merge` records
  // where it went. The row stays (archived, never deleted — see the module
  // header of services/workspace-merge.ts); `canonicalWorkspaceSlug()` follows
  // this pointer so a write that still names the retired slug lands on the
  // live one instead of re-creating data in an archived org.
  const wsCols = new Set((db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map(c => c.name))
  if (!wsCols.has('merged_into')) {
    db.exec('ALTER TABLE workspaces ADD COLUMN merged_into TEXT')
  }
  // obj 900870: "Delete" on an ARCHIVED workspace is a reversible soft-delete.
  // The row (and every card, secret, repo and membership that names the slug)
  // stays; `deleted_at` only takes it off the admin archived list. Recover with
  // `POST /api/admin/workspaces/:slug/undelete`, which puts it back in the
  // archived list. See services/workspaces.ts → softDeleteArchivedWorkspace.
  if (!wsCols.has('deleted_at')) {
    db.exec('ALTER TABLE workspaces ADD COLUMN deleted_at TEXT')
  }
  if (!wsCols.has('deleted_by')) {
    db.exec('ALTER TABLE workspaces ADD COLUMN deleted_by INTEGER')
  }
  // obj 904925: the workspace charter — three short admin-written notes that
  // go into this workspace's bot chat and card worker prompts
  // (services/workspace-charter.ts). NULL = not set = nothing in any prompt.
  for (const col of ['charter_owns', 'charter_never_touches', 'charter_source_of_truth']) {
    if (!wsCols.has(col)) db.exec(`ALTER TABLE workspaces ADD COLUMN ${col} TEXT`)
  }

  // obj 900803 (white-label): a fresh install starts with NO workspaces — the
  // first-run setup / Settings → Workspaces creates the operator's own. This used
  // to INSERT OR IGNORE the original author's businesses (with their vault paths
  // and badge colours) on every boot. Removing the seed never deletes a row, so
  // an install that already has those workspaces keeps them exactly as they are.

  // workspace_repos — admin-managed repos/projects attached to a workspace via
  // the Config page. Persisted separately from the legacy read-only
  // workspaces.json `projects[]` (which remain the seed roster). Cascades when
  // a workspace row is removed.
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_repos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace TEXT NOT NULL REFERENCES workspaces(slug) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT,
      github TEXT,
      repo_path TEXT,
      stack TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_repos_workspace ON workspace_repos(workspace);
  `)
  const repoCols = new Set(
    (db.prepare('PRAGMA table_info(workspace_repos)').all() as { name: string }[]).map(c => c.name),
  )
  if (!repoCols.has('docs_path')) {
    db.exec("ALTER TABLE workspace_repos ADD COLUMN docs_path TEXT NOT NULL DEFAULT 'docs/product'")
  }
  if (!repoCols.has('docs_enabled')) {
    db.exec('ALTER TABLE workspace_repos ADD COLUMN docs_enabled INTEGER NOT NULL DEFAULT 1')
  }

  // code_health_jobs (obj 901770) — the recurring code-health Job for ONE linked
  // repo (services/code-health.ts). No row = off: nothing runs on an existing
  // install until an admin switches it on for a repo. The schedule itself is an
  // ordinary AI routine named `code-health:<repo id>` that this row drives.
  // No FK on repo_id on purpose: removing a repo switches the routine off and
  // keeps this row so the run history on the Jobs page survives.
  db.exec(`
    CREATE TABLE IF NOT EXISTS code_health_jobs (
      repo_id INTEGER PRIMARY KEY,
      workspace TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      cadence TEXT NOT NULL DEFAULT 'weekly',
      routine_id INTEGER,
      run_as_user_id INTEGER,
      updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `)

  // workspace_integrations — per-workspace connections to external platforms
  // (GitHub org, PostHog project). `config` holds the RAW secrets (PAT / project
  // + personal API keys) as JSON and is SERVER-ONLY: it is never returned by any
  // API response (routes mask to a last-4 fingerprint) and never logged. One row
  // per (workspace, kind). Cascades when the workspace row is removed.
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_integrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace TEXT NOT NULL REFERENCES workspaces(slug) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      config TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'disconnected',
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(workspace, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_integrations_workspace ON workspace_integrations(workspace);
  `)

  // Gmail triage: stores per-message classification results
  db.exec(`
    CREATE TABLE IF NOT EXISTS gmail_triage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL UNIQUE,
      thread_id TEXT,
      from_address TEXT,
      subject TEXT,
      snippet TEXT,
      label TEXT NOT NULL CHECK(label IN ('live', 'junk')),
      classified_at TEXT NOT NULL DEFAULT (datetime('now')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_gmail_triage_label ON gmail_triage(label);
    CREATE INDEX IF NOT EXISTS idx_gmail_triage_classified_at ON gmail_triage(classified_at);
  `)

  // Granola tables: mirror what scripts/granola-ingest.ts already creates so the
  // server side can rely on them being present at startup (Phase 1 of personal CRM).
  db.exec(`
    CREATE TABLE IF NOT EXISTS granola_processed_meetings (
      id TEXT PRIMARY KEY,
      title TEXT,
      meeting_date TEXT,
      -- NOTE: this CHECK list must be kept in sync with scripts/granola-ingest.ts
      -- (validWorkspaces + its own copy of this DDL). SQLite cannot ALTER a
      -- CHECK constraint, so widening it here only affects FRESH databases; an
      -- existing prod DB keeps whatever list it was created with until the
      -- table is rebuilt.
      workspace TEXT CHECK(workspace IN ('example', 'example-project', 'personal', 'operator', 'example2', 'example5')),
      vault_path TEXT,
      processed_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS granola_action_items (
      id TEXT PRIMARY KEY,
      meeting_id TEXT REFERENCES granola_processed_meetings(id),
      status TEXT NOT NULL DEFAULT 'pending-review'
        CHECK(status IN ('pending-review', 'approved', 'dismissed')),
      title TEXT,
      description TEXT,
      workspace TEXT,
      priority INTEGER NOT NULL DEFAULT 2,
      owner TEXT,
      deadline TEXT,
      source_excerpt TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      reviewed_at TEXT
    );
  `)

  // related_contacts on granola_action_items: JSON array of contact vault_paths
  // populated by Phase 3 attendee resolver. Add idempotently.
  const aiCols = db.prepare('PRAGMA table_info(granola_action_items)').all() as { name: string }[]
  const aiNames = new Set(aiCols.map(c => c.name))
  if (!aiNames.has('related_contacts')) {
    db.exec("ALTER TABLE granola_action_items ADD COLUMN related_contacts TEXT NOT NULL DEFAULT '[]'")
  }

  // contacts_index: derived from vault contact frontmatter. Rebuilt on demand.
  // vault_path is the canonical PK so the same file in two scans always lands
  // on the same row.
  db.exec(`
    CREATE TABLE IF NOT EXISTS contacts_index (
      vault_path        TEXT PRIMARY KEY,
      name              TEXT NOT NULL,
      email             TEXT,
      phone             TEXT,
      company           TEXT,
      role              TEXT,
      tags              TEXT NOT NULL DEFAULT '[]',
      follow_up_days    INTEGER,
      last_interaction  TEXT,
      next_touchpoint   TEXT,
      confidence        TEXT NOT NULL DEFAULT 'high',
      workspace         TEXT,
      updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_contacts_next_touchpoint ON contacts_index(next_touchpoint);
    CREATE INDEX IF NOT EXISTS idx_contacts_email ON contacts_index(email);
    CREATE INDEX IF NOT EXISTS idx_contacts_name ON contacts_index(name);
  `)

  // Phase 8: additive hygiene migrations. All idempotent — guarded by introspection.

  // users.email — nullable column for invites / display. Existing rows stay NULL
  // until backfilled out-of-band; admin-users CRUD will write it for new users.
  const userCols = db.prepare('PRAGMA table_info(users)').all() as { name: string }[]
  const userColNames = new Set(userCols.map(c => c.name))
  if (!userColNames.has('email')) {
    db.exec('ALTER TABLE users ADD COLUMN email TEXT')
  }
  // Per-user Command Center API key (Agent API / Grok Bot). Hash only — the
  // plaintext is shown once in Settings → You and never stored.
  if (!userColNames.has('api_token_hash')) {
    db.exec('ALTER TABLE users ADD COLUMN api_token_hash TEXT')
  }
  if (!userColNames.has('api_token_last4')) {
    db.exec('ALTER TABLE users ADD COLUMN api_token_last4 TEXT')
  }
  if (!userColNames.has('api_token_created_at')) {
    db.exec('ALTER TABLE users ADD COLUMN api_token_created_at TEXT')
  }
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_api_token_hash ON users(api_token_hash) WHERE api_token_hash IS NOT NULL',
  )
  // obj 719935: a one-time setup password (client installer) must be replaced at
  // first sign-in, and stops working after password_setup_expires_at.
  if (!userColNames.has('must_change_password')) {
    db.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0')
  }
  if (!userColNames.has('password_setup_expires_at')) {
    db.exec('ALTER TABLE users ADD COLUMN password_setup_expires_at TEXT')
  }

  // A card with no recorded starter (a routine or internal card) gets a REAL
  // owner and where it came from (obj 905164): its assignee, else who asked for
  // its goal (loop). Only when neither names a person does it go to the first
  // admin, and that is recorded as `admin_fallback` so nothing downstream reads
  // it as "this admin started the card". Idempotent; rows that already have a
  // starter are never touched.
  backfillStarterlessCards(db)
  const firstAdmin = db
    .prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")
    .get() as { id: number } | undefined
  if (firstAdmin) {
    db.prepare('UPDATE mentor_threads SET created_by = ? WHERE created_by IS NULL')
      .run(firstAdmin.id)
  }

  // Delete orphan user_workspaces rows that reference a workspace slug no
  // longer present in the `workspaces` table (e.g. pre-rename "personal" rows
  // left behind after the operator rename). Members can never see these — they
  // just clutter membership queries and confuse the admin UI.
  db.exec(`
    DELETE FROM user_workspaces
    WHERE workspace NOT IN (SELECT slug FROM workspaces)
  `)

}

/**
 * obj 905164: give every card with no starter a real owner and its source
 * (`objectives.created_by_source`, additive): `assignee`, `goal_requester`, or
 * `admin_fallback` (the first admin, marked as a fallback). Returns how many
 * rows were filled per source.
 */
export function backfillStarterlessCards(db: Database.Database): { assignee: number; goal_requester: number; admin_fallback: number } {
  const out = { assignee: 0, goal_requester: 0, admin_fallback: 0 }
  const cols = new Set((db.prepare('PRAGMA table_info(objectives)').all() as Array<{ name: string }>).map(c => c.name))
  if (!cols.has('created_by')) return out
  if (!cols.has('created_by_source')) db.exec('ALTER TABLE objectives ADD COLUMN created_by_source TEXT')
  const hasTable = (name: string): boolean => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  const userCols = new Set((db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map(c => c.name))
  const person = (col: string): string =>
    `EXISTS (SELECT 1 FROM users pu WHERE pu.id = ${col}${userCols.has('kind') ? " AND COALESCE(pu.kind, 'person') = 'person'" : ''})`
  if (cols.has('assigned_user_id')) {
    out.assignee = db.prepare(
      `UPDATE objectives SET created_by = assigned_user_id, created_by_source = 'assignee'
        WHERE created_by IS NULL AND assigned_user_id IS NOT NULL AND ${person('objectives.assigned_user_id')}`,
    ).run().changes
  }
  if (hasTable('loop_cards') && hasTable('loops')) {
    const requester = '(SELECT l.requested_by_user_id FROM loop_cards lc JOIN loops l ON l.id = lc.loop_id WHERE lc.objective_id = objectives.id)'
    out.goal_requester = db.prepare(
      `UPDATE objectives SET created_by = ${requester}, created_by_source = 'goal_requester'
        WHERE created_by IS NULL AND ${person(requester)}`,
    ).run().changes
  }
  const firstAdmin = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get() as { id: number } | undefined
  if (firstAdmin) {
    out.admin_fallback = db.prepare("UPDATE objectives SET created_by = ?, created_by_source = 'admin_fallback' WHERE created_by IS NULL").run(firstAdmin.id).changes
  }
  return out
}
