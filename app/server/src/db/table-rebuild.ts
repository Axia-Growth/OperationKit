/**
 * Safe SQLite table rebuilds + boot-migration markers (obj 902488, audit F24).
 *
 * SQLite cannot ALTER a CHECK, a NOT NULL or a foreign key, so changing one
 * means create-new → copy → drop → rename. Done naively that is dangerous:
 *
 *  - With `foreign_keys = ON`, `DROP TABLE` runs an implicit `DELETE FROM`,
 *    which fires every `ON DELETE CASCADE` / `SET NULL` in the child tables:
 *    rebuilding `objectives` would wipe or orphan the rows that point at it.
 *  - Without a transaction a crash between DROP and RENAME loses the table.
 *  - Rebuilding the column list from `PRAGMA table_info` silently drops every
 *    column-level `REFERENCES` and `CHECK` (table_info does not report them).
 *  - `ALTER TABLE … RENAME` re-parses every trigger and view in the schema; one
 *    on ANOTHER table that names the (just dropped) table aborts the rename with
 *    "error in trigger …: no such table".
 *  - `DROP TABLE` takes the table's indexes, triggers and `sqlite_sequence` row
 *    with it; an id counter that falls back to MAX(id) re-issues deleted ids.
 *
 * `rebuildTable` does the documented 12-step procedure
 * (https://www.sqlite.org/lang_altertable.html#otheralter) once, for every
 * caller: foreign keys OFF + `legacy_alter_table` ON around ONE transaction,
 * indexes / triggers / sequence restored, and a foreign-key check that throws
 * (rolling the whole rebuild back) if the rebuild created a violation that was
 * not there before. `rebuildTableWithOverrides` derives the new table from the
 * STORED `CREATE TABLE` text, so every constraint not explicitly changed is
 * kept byte for byte.
 *
 * `runOnce` / `schema_migrations` let a one-time boot backfill or index rebuild
 * run exactly once per database instead of on every server start.
 */
import type Database from 'better-sqlite3'

// ── schema_migrations markers ──────────────────────────────────────────────

/** Create the marker table (idempotent). */
export function ensureSchemaMigrations(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`)
}

export function hasMigration(db: Database.Database, name: string): boolean {
  ensureSchemaMigrations(db)
  return !!db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(name)
}

/**
 * Run `fn` once per database. The marker is written in the same transaction as
 * `fn`, so a crash mid-way leaves neither (the next boot simply retries).
 * Returns true when `fn` ran on this call.
 */
export function runOnce(db: Database.Database, name: string, fn: () => void): boolean {
  if (hasMigration(db, name)) return false
  db.transaction(() => {
    fn()
    db.prepare('INSERT OR IGNORE INTO schema_migrations (name) VALUES (?)').run(name)
  })()
  return true
}

// ── stored-SQL inspection ──────────────────────────────────────────────────

/** The stored `CREATE …` text of a table / index / trigger, or null. */
export function storedSql(db: Database.Database, name: string, type: 'table' | 'index' | 'trigger' = 'table'): string | null {
  const row = db.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get(type, name) as { sql: string | null } | undefined
  return row?.sql ?? null
}

/**
 * The string literals of the first `CHECK(<column> IN (...))` in a table's
 * stored SQL, or null when that column has no such CHECK. Used instead of the
 * old probe `INSERT`+`DELETE` (which advanced `sqlite_sequence` on every boot).
 */
export function checkInLiterals(createSql: string, column: string): string[] | null {
  const col = column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp(`CHECK\\s*\\(\\s*["\`\\[]?${col}["\`\\]]?\\s+IN\\s*\\(([^)]*)\\)`, 'i').exec(createSql)
  if (!m) return null
  return [...m[1].matchAll(/'((?:[^']|'')*)'/g)].map(x => x[1].replace(/''/g, "'"))
}

// ── CREATE TABLE text parsing ──────────────────────────────────────────────

/** Index of the paren that closes the one at `open`, skipping quotes and comments. */
function matchParen(sql: string, open: number): number {
  let depth = 0
  for (let i = open; i < sql.length; i++) {
    const ch = sql[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = sql.indexOf(ch, i + 1)
      if (end < 0) break
      i = end
      // A doubled quote ('') continues the same literal: the loop re-enters it.
      continue
    }
    if (ch === '[') { const end = sql.indexOf(']', i + 1); if (end < 0) break; i = end; continue }
    if (ch === '-' && sql[i + 1] === '-') { const end = sql.indexOf('\n', i); i = end < 0 ? sql.length : end; continue }
    if (ch === '/' && sql[i + 1] === '*') { const end = sql.indexOf('*/', i + 2); i = end < 0 ? sql.length : end + 1; continue }
    if (ch === '(') depth++
    else if (ch === ')') { depth--; if (depth === 0) return i }
  }
  throw new Error('unbalanced parentheses in stored CREATE TABLE')
}

/** Split on commas at paren depth 0, skipping quotes and comments. */
function splitTopLevel(body: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === "'" || ch === '"' || ch === '`') { const end = body.indexOf(ch, i + 1); i = end < 0 ? body.length : end; continue }
    if (ch === '[') { const end = body.indexOf(']', i + 1); i = end < 0 ? body.length : end; continue }
    if (ch === '-' && body[i + 1] === '-') { const end = body.indexOf('\n', i); i = end < 0 ? body.length : end; continue }
    if (ch === '/' && body[i + 1] === '*') { const end = body.indexOf('*/', i + 2); i = end < 0 ? body.length : end + 1; continue }
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === ',' && depth === 0) { parts.push(body.slice(start, i)); start = i + 1 }
  }
  parts.push(body.slice(start))
  return parts.map(p => p.trim()).filter(p => p.length > 0)
}

/** Drop leading `--` / block comments so the first token can be classified. */
function stripLeadingComments(s: string): string {
  let out = s.trimStart()
  for (;;) {
    if (out.startsWith('--')) { const nl = out.indexOf('\n'); out = nl < 0 ? '' : out.slice(nl + 1).trimStart(); continue }
    if (out.startsWith('/*')) { const end = out.indexOf('*/'); out = end < 0 ? '' : out.slice(end + 2).trimStart(); continue }
    return out
  }
}

const TABLE_CONSTRAINT = /^(CONSTRAINT\b|PRIMARY\s+KEY\b|UNIQUE\b|CHECK\b|FOREIGN\s+KEY\b)/i

export interface ParsedCreateTable {
  /** Column definitions in order: name (unquoted) + full original text. */
  columns: { name: string; def: string }[]
  /** Table constraints (PRIMARY KEY(...), UNIQUE(...), CHECK, FOREIGN KEY, CONSTRAINT …). */
  constraints: string[]
  /** Text after the closing paren (`WITHOUT ROWID`, `STRICT`), may be ''. */
  suffix: string
}

function unquote(id: string): string {
  const m = /^["`[](.*)["`\]]$/.exec(id)
  return m ? m[1] : id
}

/** Parse a stored `CREATE TABLE name (…) [suffix]` into columns and constraints. */
export function parseCreateTable(createSql: string): ParsedCreateTable {
  const open = createSql.indexOf('(')
  if (open < 0) throw new Error('not a CREATE TABLE statement')
  const close = matchParen(createSql, open)
  const columns: ParsedCreateTable['columns'] = []
  const constraints: string[] = []
  for (const part of splitTopLevel(createSql.slice(open + 1, close))) {
    const head = stripLeadingComments(part)
    if (TABLE_CONSTRAINT.test(head)) { constraints.push(head); continue }
    const name = /^("[^"]*"|`[^`]*`|\[[^\]]*\]|[^\s(]+)/.exec(head)?.[1]
    if (!name) throw new Error(`cannot read column definition: ${head.slice(0, 60)}`)
    columns.push({ name: unquote(name), def: head })
  }
  return { columns, constraints, suffix: createSql.slice(close + 1).trim() }
}

/** Remove every `[CONSTRAINT name] CHECK (…)` clause from a column definition. */
export function stripColumnChecks(def: string): string {
  let out = def
  for (;;) {
    const m = /(\s+CONSTRAINT\s+("[^"]*"|`[^`]*`|\[[^\]]*\]|\S+))?\s+CHECK\s*\(/i.exec(out)
    if (!m) return out
    const open = m.index + m[0].length - 1
    const close = matchParen(out, open)
    out = out.slice(0, m.index) + out.slice(close + 1)
  }
}

function constraintChecksColumn(constraint: string, column: string): boolean {
  const col = column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^(CONSTRAINT\\s+\\S+\\s+)?CHECK\\s*\\(\\s*["\`\\[]?${col}["\`\\]]?\\b`, 'i').test(constraint)
}

// ── the rebuild ────────────────────────────────────────────────────────────

export interface RebuildTableSpec {
  /** Table to rebuild. */
  table: string
  /** Full CREATE TABLE statement for the replacement, named `tmpName`. */
  createSql: (tmpName: string) => string
  /** Columns of the NEW table to fill, in order. */
  intoColumns: string[]
  /** Matching SELECT expressions over the OLD table (defaults to `intoColumns`). */
  selectExprs?: string[]
  /** Indexes of the old table NOT to re-create (by name). */
  skipIndexes?: (name: string) => boolean
  /** Triggers of the old table NOT to re-create (by name). */
  skipTriggers?: (name: string) => boolean
  /** SQL run inside the same transaction after indexes/triggers are restored. */
  after?: string
}

type FkRow = { table: string; parent: string; fkid: number }

/** Tables whose foreign keys point at `table`, plus `table` itself. */
function fkRelatedTables(db: Database.Database, table: string): string[] {
  const all = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]
  const out = new Set<string>([table])
  for (const { name } of all) {
    try {
      const fks = db.prepare(`PRAGMA foreign_key_list("${name.replace(/"/g, '""')}")`).all() as { table: string }[]
      if (fks.some(f => f.table.toLowerCase() === table.toLowerCase())) out.add(name)
    } catch { /* unreadable table: not ours to judge */ }
  }
  return [...out]
}

/**
 * Foreign-key violations that involve `table` (as child or parent). Checked per
 * table, not database-wide, so an unrelated table with a broken FK declaration
 * (which makes `foreign_key_check` throw) cannot block this rebuild. Counted per
 * (child, parent, fk) so violations that already existed (e.g. dangling
 * parent_id rows) are compared, not treated as new.
 */
function fkViolationCounts(db: Database.Database, tables: string[], table: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const t of tables) {
    let rows: FkRow[]
    try {
      rows = db.prepare(`PRAGMA foreign_key_check("${t.replace(/"/g, '""')}")`).all() as FkRow[]
    } catch {
      continue
    }
    for (const r of rows) {
      if (r.table !== table && r.parent.toLowerCase() !== table.toLowerCase()) continue
      const k = `${r.table} -> ${r.parent} (fk ${r.fkid})`
      counts.set(k, (counts.get(k) ?? 0) + 1)
    }
  }
  return counts
}

/**
 * Rebuild `spec.table` safely (see the file header). Returns false, changing
 * nothing, when it cannot run safely: foreign keys are ON and a transaction is
 * already open, so they cannot be switched off and the DROP would cascade.
 * Throws (with the database unchanged) when the copy or the foreign-key check
 * fails.
 */
export function rebuildTable(db: Database.Database, spec: RebuildTableSpec): boolean {
  const { table } = spec
  const fkOn = Number(db.pragma('foreign_keys', { simple: true })) === 1
  if (fkOn && db.inTransaction) {
    console.warn(`[db] ${table} rebuild skipped: called inside a transaction with foreign keys on; it runs at the next boot`)
    return false
  }
  const tmp = `${table}__rebuild`
  const indexes = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL")
    .all(table) as { name: string; sql: string }[]
  const triggers = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND sql IS NOT NULL")
    .all(table) as { name: string; sql: string }[]
  const hasSeq = !!storedSql(db, 'sqlite_sequence')
  const oldSeq = hasSeq
    ? ((db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(table) as { seq: number } | undefined)?.seq ?? null)
    : null
  const select = spec.selectExprs ?? spec.intoColumns
  if (select.length !== spec.intoColumns.length) throw new Error(`${table} rebuild: column/select length mismatch`)

  const legacyWas = Number(db.pragma('legacy_alter_table', { simple: true })) === 1
  const related = fkRelatedTables(db, table)
  const violationsBefore = fkViolationCounts(db, related, table)
  if (fkOn) db.pragma('foreign_keys = OFF')
  if (!legacyWas) db.pragma('legacy_alter_table = ON')
  try {
    db.transaction(() => {
      db.exec(`DROP TABLE IF EXISTS "${tmp}"`)
      db.exec(spec.createSql(tmp))
      db.exec(`INSERT INTO "${tmp}" (${spec.intoColumns.join(', ')}) SELECT ${select.join(', ')} FROM "${table}"`)
      db.exec(`DROP TABLE "${table}"`)
      db.exec(`ALTER TABLE "${tmp}" RENAME TO "${table}"`)
      for (const i of indexes) {
        if (spec.skipIndexes?.(i.name)) continue
        db.exec(i.sql.replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+(IF\s+NOT\s+EXISTS\s+)?/i, (_m, u) => `CREATE ${u ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS `))
      }
      for (const t of triggers) {
        if (spec.skipTriggers?.(t.name)) continue
        db.exec(t.sql)
      }
      if (oldSeq !== null) {
        // Never let the id counter go backwards (a deleted top id must not be re-issued).
        db.prepare('UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = ?').run(oldSeq, table)
        db.prepare('INSERT INTO sqlite_sequence (name, seq) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)').run(table, oldSeq, table)
      }
      if (spec.after) db.exec(spec.after)
      const added = [...fkViolationCounts(db, related, table)]
        .filter(([k, n]) => n > (violationsBefore.get(k) ?? 0))
        .map(([k, n]) => `${k}: ${n - (violationsBefore.get(k) ?? 0)} new`)
      if (added.length) throw new Error(`${table} rebuild would create foreign-key violations: ${added.join('; ')}`)
    })()
  } finally {
    if (!legacyWas) db.pragma('legacy_alter_table = OFF')
    if (fkOn) db.pragma('foreign_keys = ON')
  }
  return true
}

export interface OverrideRebuildOptions {
  /** Column name → full replacement column definition. */
  overrides?: Record<string, string>
  /** Columns whose CHECK clauses (column-level and table-level) are removed. */
  stripChecks?: string[]
  skipTriggers?: (name: string) => boolean
}

/**
 * Rebuild `table` from its STORED `CREATE TABLE` text, replacing only the named
 * column definitions (and/or dropping the named columns' CHECKs). Every other
 * column keeps its exact definition — `REFERENCES`, `CHECK`, `COLLATE`,
 * `DEFAULT` — and every table constraint is kept unless it is a CHECK on an
 * overridden / stripped column.
 */
export function rebuildTableWithOverrides(db: Database.Database, table: string, opts: OverrideRebuildOptions): boolean {
  const sql = storedSql(db, table)
  if (!sql) throw new Error(`${table} rebuild: table does not exist`)
  const parsed = parseCreateTable(sql)
  const overrides = opts.overrides ?? {}
  const strip = new Set(opts.stripChecks ?? [])
  const names = new Set(parsed.columns.map(c => c.name))
  for (const c of [...Object.keys(overrides), ...strip]) {
    if (!names.has(c)) throw new Error(`${table} rebuild: no column ${c}`)
  }
  const changed = new Set([...Object.keys(overrides), ...strip])
  const defs = parsed.columns.map(c => {
    if (overrides[c.name]) return overrides[c.name]
    if (strip.has(c.name)) return stripColumnChecks(c.def)
    return c.def
  })
  const constraints = parsed.constraints.filter(k => ![...changed].some(col => constraintChecksColumn(k, col)))
  const body = [...defs, ...constraints].join(',\n  ')
  const cols = parsed.columns.map(c => `"${c.name}"`)
  return rebuildTable(db, {
    table,
    createSql: tmp => `CREATE TABLE "${tmp}" (\n  ${body}\n)${parsed.suffix ? ` ${parsed.suffix}` : ''}`,
    intoColumns: cols,
    skipTriggers: opts.skipTriggers,
  })
}
