// The compiled-plan check for memory_sql (obj 902183 layer 2; moved here in
// obj 902541). It runs INSIDE the short-lived child (memory-sql-runner.mjs) on
// the read-only, query_only handle, so the server process never compiles a
// caller's SQL: the compile is under the child's wall clock, address-space cap
// and empty environment, like the query itself.
//
// Plain ESM (the child starts with bare `node`, no TypeScript loader). The
// lists it checks against come from the server (sql-guard.ts
// `memorySqlPlanRules`), so there is one source for them.

const OPEN_OPS = new Set(['OpenRead', 'OpenWrite', 'ReopenIdx', 'OpenDup'])
const FUNC_OPS = new Set(['Function', 'PureFunc', 'Function0', 'PureFunc0', 'AggStep', 'AggStep1', 'AggValue', 'AggInverse', 'AggFinal'])

const refuse = (code, reason) => ({ ok: false, code, reason })

/**
 * Prepare `sql` on `db` (compile only), then check: better-sqlite3 says reader
 * + read-only; every schema object the text names is allowed; the EXPLAIN
 * program opens only allowed tables' b-trees in the main database (by root
 * page) and calls no denied function. Returns the prepared statement only when
 * every check passed. Never executes the query.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {string} sql
 * @param {unknown[] | Record<string, unknown> | undefined} params
 * @param {{ allowedObjects: string[], planTables: string[], deniedFunctions: string[], named: string[] }} rules
 */
export function checkCompiledPlan(db, sql, params, rules) {
  let stmt
  try {
    stmt = db.prepare(sql)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/more than one statement/i.test(msg)) return refuse('multiple_statements', 'Only one statement is allowed')
    return refuse('sql_error', msg.slice(0, 300))
  }
  if (!stmt.reader || !stmt.readonly) return refuse('not_read_only', 'Only a read-only query that returns rows is allowed')

  const allowedNames = new Set(rules.allowedObjects)
  const planTables = new Set(rules.planTables)
  const denied = new Set(rules.deniedFunctions)
  const named = new Set(rules.named)
  const objects = db.prepare('SELECT name, type, tbl_name, rootpage FROM sqlite_schema').all()
  for (const o of objects) {
    const name = String(o.name).toLowerCase()
    if (!named.has(name)) continue
    const owner = o.type === 'index' || o.type === 'trigger' ? String(o.tbl_name).toLowerCase() : name
    if (!allowedNames.has(name) && !allowedNames.has(owner)) {
      return refuse('forbidden_table', `${o.name} is not one of the tables memory_sql may read`)
    }
  }

  const rootOwner = new Map([[1, 'sqlite_schema']])
  for (const o of objects) if (o.rootpage) rootOwner.set(o.rootpage, String(o.tbl_name).toLowerCase())
  let plan
  try {
    // EXPLAIN compiles the same text into its program for inspection; it never runs the query.
    const explain = db.prepare(`EXPLAIN ${sql}`)
    plan = Array.isArray(params) ? explain.all(...params) : params ? explain.all(params) : explain.all()
  } catch (err) {
    return refuse('sql_error', (err instanceof Error ? err.message : String(err)).slice(0, 300))
  }
  for (const op of plan) {
    if (OPEN_OPS.has(op.opcode)) {
      if (op.opcode === 'OpenWrite') return refuse('not_read_only', 'The query would write')
      if (op.p3 !== 0) return refuse('forbidden_table', 'Only the memory file itself may be read (no other database)')
      if (op.opcode === 'OpenDup') continue
      const owner = rootOwner.get(op.p2)
      if (!owner || !planTables.has(owner)) {
        return refuse('forbidden_table', `The query reads ${owner ?? 'an unknown table'}, which memory_sql may not read`)
      }
    }
    if (FUNC_OPS.has(op.opcode) && typeof op.p4 === 'string') {
      const fn = op.p4.replace(/\(.*$/, '').toLowerCase()
      if (denied.has(fn)) return refuse('forbidden_function', `The function ${fn}() is not allowed`)
    }
  }
  return { ok: true, stmt }
}
