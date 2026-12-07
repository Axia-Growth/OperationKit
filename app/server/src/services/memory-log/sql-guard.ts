/**
 * The read-only SQL wall for `memory_sql` (obj 902183, docs/design/EVENT-LOG-MEMORY.md §8 "Read-only SQL").
 *
 * The SQL tool is the one most likely to break the workspace wall, so it has
 * layers. These are the two checks that run BEFORE any row is read:
 *
 *   1. `checkMemorySqlText` — static, on the text: one statement that starts
 *      with SELECT or WITH, no ATTACH / DETACH / PRAGMA / write keyword, no
 *      denied function (load_extension, randomblob, …), no `pragma_*` or
 *      page-level virtual table. Comments and string literals are skipped, so
 *      `/* x *\/ attach` and `'attach'` are read for what they are.
 *   2. `checkCompiledPlan` (memory-sql-plan.mjs, with `memorySqlPlanRules`
 *      from here) — on a prepared statement against the real file, INSIDE the
 *      child runner, so the server process never compiles caller SQL:
 *      better-sqlite3 must say it is a reader and read-only, every schema object
 *      the text names must be on MEMORY_SQL_OBJECTS, and the EXPLAIN program may
 *      only open b-trees of allowed tables (by root page, so a quoted or
 *      oddly-cased name cannot slip past) in the main database, and may only call
 *      functions that are not denied (by the opcode's own function name).
 *
 * The other layers live elsewhere: the FILE is the workspace wall (the query
 * runs on `memory/<ws>.db` only, opened read-only, chosen by the server from the
 * caller — sql.ts), and the query executes in a short-lived child process with a
 * wall clock, an address-space limit and row/byte caps (memory-sql-runner.mjs).
 *
 * There is no "workspace = ?" predicate to forget: a memory file holds ONE
 * workspace's rows and nothing else (store.ts), and ATTACH — the only way to
 * reach a second file from SQL — is refused here twice (keyword, and
 * `stmt.reader === false`).
 */
import type { MemorySqlPlanRules } from './memory-sql-plan.mjs'

/** Longest SQL text accepted. A real question fits in far less. */
export const MEMORY_SQL_MAX_CHARS = 8_000

/**
 * Schema objects a query may name. Everything else in the file (purge_grants,
 * purges, ingest_cursors, the FTS shadow tables) is refused.
 */
export const MEMORY_SQL_OBJECTS: readonly string[] = [
  'events', 'events_fts', 'calls', 'call_segments', 'call_segments_fts', 'call_links', 'digests', 'card_latest',
  // The derived entity index (obj 902186): pointers back to events, rebuilt from them.
  'entity_refs', 'entities',
  'sqlite_schema', 'sqlite_master',
]

/** Tables whose b-trees (and indexes) the EXPLAIN program may open. Views expand to these. */
const PLAN_TABLES = new Set(['events', 'calls', 'call_segments', 'call_links', 'digests', 'entity_refs', 'sqlite_schema', 'sqlite_master'])

/** Keywords that never belong in a read. `replace` only as a statement (`replace(...)` is a string function). */
const FORBIDDEN_KEYWORDS = new Set([
  'attach', 'detach', 'pragma', 'vacuum', 'insert', 'update', 'delete', 'create', 'drop', 'alter', 'reindex',
  'analyze', 'begin', 'commit', 'rollback', 'savepoint', 'release', 'returning',
])

/**
 * Functions refused anywhere in the query. load_extension and the file
 * functions reach outside the database; randomblob / zeroblob are the cheap way
 * to exhaust memory; fts3_tokenizer can register a tokenizer pointer.
 */
export const MEMORY_SQL_DENIED_FUNCTIONS: readonly string[] = [
  'load_extension', 'randomblob', 'zeroblob', 'readfile', 'writefile', 'edit', 'fts3_tokenizer',
  'sqlite_compileoption_get', 'sqlite_compileoption_used',
]
const DENIED_FUNCTIONS = new Set(MEMORY_SQL_DENIED_FUNCTIONS)

/** Eponymous / page-level virtual tables that expose the file itself, not its rows. */
const DENIED_IDENT = new Set(['sqlite_dbpage', 'dbstat', 'sqlite_stmt', 'sqlite_temp_master', 'sqlite_temp_schema', 'fts5vocab'])

export type MemorySqlRefusal =
  | 'empty'
  | 'too_long'
  | 'not_select'
  | 'multiple_statements'
  | 'forbidden_keyword'
  | 'forbidden_function'
  | 'forbidden_table'
  | 'not_read_only'
  | 'sql_error'

export type MemorySqlCheck = { ok: true } | { ok: false; code: MemorySqlRefusal; reason: string }

interface Token {
  kind: 'word' | 'quoted' | 'punct'
  /** Lower-cased word / identifier, or the punctuation character. */
  value: string
}

/**
 * Split SQL into words, quoted identifiers and the punctuation the checks need
 * (`(`, `)`, `;`, `.`). Comments, string literals and numbers are dropped. An
 * unterminated comment or literal swallows the rest (SQLite would refuse it).
 */
export function tokenizeSql(sql: string): Token[] {
  const out: Token[] = []
  let i = 0
  const n = sql.length
  while (i < n) {
    const c = sql[i]
    if (c === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i)
      i = nl === -1 ? n : nl + 1
      continue
    }
    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    if (c === "'") {
      i++
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue }
          break
        }
        i++
      }
      i++
      continue
    }
    if (c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c
      let j = i + 1
      let v = ''
      while (j < n) {
        if (sql[j] === close) {
          if (close !== ']' && sql[j + 1] === close) { v += close; j += 2; continue }
          break
        }
        v += sql[j]
        j++
      }
      out.push({ kind: 'quoted', value: v.toLowerCase() })
      i = j + 1
      continue
    }
    if (/[A-Za-z_]/.test(c) || c.charCodeAt(0) > 127) {
      let j = i + 1
      while (j < n && (/[A-Za-z0-9_$]/.test(sql[j]) || sql.charCodeAt(j) > 127)) j++
      out.push({ kind: 'word', value: sql.slice(i, j).toLowerCase() })
      i = j
      continue
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1
      while (j < n && /[0-9A-Za-z_.]/.test(sql[j])) j++
      i = j
      continue
    }
    if (c === '(' || c === ')' || c === ';' || c === '.') out.push({ kind: 'punct', value: c })
    i++
  }
  return out
}

function refuse(code: MemorySqlRefusal, reason: string): MemorySqlCheck {
  return { ok: false, code, reason }
}

/** Identifiers (words + quoted) the text names, for the schema-object check. */
function identifiers(tokens: Token[]): Set<string> {
  const s = new Set<string>()
  for (const t of tokens) if (t.kind !== 'punct') s.add(t.value)
  return s
}

/** Layer 1: the text alone. */
export function checkMemorySqlText(sql: unknown): MemorySqlCheck {
  if (typeof sql !== 'string' || !sql.trim()) return refuse('empty', 'sql is required')
  if (sql.length > MEMORY_SQL_MAX_CHARS) return refuse('too_long', `sql is longer than ${MEMORY_SQL_MAX_CHARS} characters`)
  if (sql.includes('\0')) return refuse('sql_error', 'sql contains a NUL character')
  const tokens = tokenizeSql(sql)
  if (tokens.length === 0) return refuse('empty', 'sql has no statement (only comments?)')
  const first = tokens[0]
  if (first.kind !== 'word' || (first.value !== 'select' && first.value !== 'with')) {
    return refuse('not_select', 'Only one read query is allowed: it must start with SELECT or WITH')
  }
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]
    if (t.kind === 'punct' && t.value === ';') {
      if (tokens.slice(k + 1).length > 0) return refuse('multiple_statements', 'Only one statement is allowed')
      continue
    }
    if (t.kind === 'punct') continue
    const next = tokens[k + 1]
    const isCall = next?.kind === 'punct' && next.value === '('
    if (isCall && DENIED_FUNCTIONS.has(t.value)) {
      return refuse('forbidden_function', `The function ${t.value}() is not allowed`)
    }
    if (t.kind === 'word') {
      if (FORBIDDEN_KEYWORDS.has(t.value)) return refuse('forbidden_keyword', `${t.value.toUpperCase()} is not allowed: the memory log is read-only`)
      if (t.value === 'replace' && !isCall) return refuse('forbidden_keyword', 'REPLACE is not allowed: the memory log is read-only')
    }
    if (t.value.startsWith('pragma_') || DENIED_IDENT.has(t.value)) {
      return refuse('forbidden_table', `${t.value} is not allowed: query the memory tables only`)
    }
  }
  return { ok: true }
}

/**
 * Layer 2's inputs. The compiled-plan check itself (`checkCompiledPlan`,
 * memory-sql-plan.mjs) runs inside the child runner on the read-only handle, so
 * the server process never compiles a caller's SQL (obj 902541). This hands it
 * the lists to check against and the names the text uses.
 */
export function memorySqlPlanRules(sql: string): MemorySqlPlanRules {
  return {
    allowedObjects: [...MEMORY_SQL_OBJECTS],
    planTables: [...PLAN_TABLES],
    deniedFunctions: [...MEMORY_SQL_DENIED_FUNCTIONS],
    named: [...identifiers(tokenizeSql(sql))],
  }
}
