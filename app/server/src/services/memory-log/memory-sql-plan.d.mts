import type Database from 'better-sqlite3'

export interface MemorySqlPlanRules {
  /** Schema objects a query may name (MEMORY_SQL_OBJECTS). */
  allowedObjects: string[]
  /** Tables whose b-trees the EXPLAIN program may open. */
  planTables: string[]
  /** Functions refused anywhere in the query. */
  deniedFunctions: string[]
  /** Lower-cased identifiers the SQL text names (tokenizeSql). */
  named: string[]
}

export type CompiledPlanCheck =
  | { ok: true; stmt: Database.Statement }
  | { ok: false; code: 'multiple_statements' | 'sql_error' | 'not_read_only' | 'forbidden_table' | 'forbidden_function'; reason: string }

export function checkCompiledPlan(
  db: Database.Database,
  sql: string,
  params: unknown[] | Record<string, unknown> | undefined,
  rules: MemorySqlPlanRules,
): CompiledPlanCheck
