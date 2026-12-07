/**
 * `memory_sql`: one read-only query on ONE workspace's memory file (obj 902183,
 * docs/design/EVENT-LOG-MEMORY.md §8 "Read-only SQL").
 *
 * Layers, in order:
 *   1. One file. The query runs on `memory/<ws>.db` only. `workspace` comes from
 *      the CALLER (routes resolve it, see access.ts), never from the SQL.
 *   2. Text check (sql-guard.ts) here, then the compiled-plan check
 *      (memory-sql-plan.mjs) inside the child on its read-only handle: one
 *      SELECT/WITH, no ATTACH / PRAGMA / write, only allowed tables and
 *      functions. The server process never compiles the caller's SQL.
 *   3. A separate process (memory-sql-runner.mjs) with a wall clock (SIGKILL),
 *      an address-space limit (util-linux `prlimit --as`, Linux; no shell), a
 *      small V8 heap, an empty environment, and row / byte caps on what comes back.
 * Restricted calls live in `<ws>.restricted.db`, which this function never opens.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { memoryFilePath, openMemoryReader, toMemoryFileRef } from './store.js'
import { checkMemorySqlText, memorySqlPlanRules, type MemorySqlRefusal } from './sql-guard.js'

const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'memory-sql-runner.mjs')

export const MEMORY_SQL_LIMITS = {
  timeoutMs: 3_000,
  maxRows: 500,
  maxBytes: 256 * 1024,
  /**
   * Address-space cap for the child (KiB; applied as `prlimit --as=<bytes>`), Linux only. SQLite's own
   * `hard_heap_limit` does nothing in better-sqlite3's build (memory statistics
   * are compiled off), so the OS limit is what makes a huge allocation fail with
   * "out of memory" inside the child. 1 GiB: node itself needs ~0.7 GiB of
   * address space to start. Env CC_MEMORY_SQL_VMEM_KB overrides (tests, other hosts).
   */
  vmemKb: 1_048_576,
} as const

function vmemKb(): number {
  const n = Number(process.env.CC_MEMORY_SQL_VMEM_KB)
  return Number.isInteger(n) && n >= 262_144 && n <= 64 * 1024 * 1024 ? n : MEMORY_SQL_LIMITS.vmemKb
}

/**
 * util-linux `prlimit`, at a fixed absolute path (never looked up on PATH). It sets
 * RLIMIT_AS on itself and then execs node with the argument array it was given, so
 * no shell ever parses a command string (obj 902562, CodeQL
 * js/shell-command-injection-from-environment). Null = not installed: the caller
 * refuses to run the query rather than run it uncapped.
 */
const PRLIMIT_PATHS = ['/usr/bin/prlimit', '/bin/prlimit'] as const
export function prlimitBinary(exists: (p: string) => boolean = fs.existsSync): string | null {
  return PRLIMIT_PATHS.find(p => exists(p)) ?? null
}

/**
 * The child's command and arguments. Linux: `prlimit --as=<bytes> -- <node> <args>`;
 * prlimit exits without starting node when it cannot apply the cap, so a cap that did
 * not apply never runs a query (the caller sees no result: runner_error). Elsewhere:
 * node directly (no RLIMIT_AS to set). Throws when the cap cannot be applied on Linux.
 */
export function memorySqlChildCommand(
  nodeArgs: readonly string[],
  opts: { platform?: NodeJS.Platform; prlimit?: string | null; vmemKb?: number } = {},
): { command: string; args: string[] } {
  const platform = opts.platform ?? process.platform
  if (platform !== 'linux') return { command: process.execPath, args: [...nodeArgs] }
  const prlimit = opts.prlimit === undefined ? prlimitBinary() : opts.prlimit
  if (!prlimit) throw new MemorySqlError('runner_error', 'memory_sql cannot cap the query process memory (prlimit is not installed), so the query was not run', 500)
  const kb = opts.vmemKb ?? vmemKb()
  if (!Number.isSafeInteger(kb) || kb <= 0) throw new MemorySqlError('runner_error', 'memory_sql has no valid memory cap, so the query was not run', 500)
  return { command: prlimit, args: [`--as=${kb * 1024}`, '--', process.execPath, ...nodeArgs] }
}

export type MemorySqlErrorCode = MemorySqlRefusal | 'bad_params' | 'timeout' | 'memory_limit' | 'runner_error'

export class MemorySqlError extends Error {
  constructor(public code: MemorySqlErrorCode, message: string, public status = 400) { super(message) }
}

export interface MemorySqlResult {
  workspace: string
  columns: string[]
  rows: unknown[][]
  row_count: number
  truncated: boolean
  truncated_by: 'rows' | 'bytes' | null
  ms: number
  note?: string
}

export interface RunMemorySqlOptions {
  workspace: string
  sql: unknown
  params?: unknown
  /** Lower-only overrides (tests, a caller's `limit`). Never above MEMORY_SQL_LIMITS. */
  timeoutMs?: number
  maxRows?: number
  maxBytes?: number
}

type Param = string | number | null

function checkParams(params: unknown): Param[] | Record<string, Param> | undefined {
  if (params === undefined || params === null) return undefined
  const ok = (v: unknown): v is Param => v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))
  if (Array.isArray(params)) {
    if (params.length > 32 || !params.every(ok)) throw new MemorySqlError('bad_params', 'params must be up to 32 strings, numbers or nulls')
    return params as Param[]
  }
  if (typeof params === 'object') {
    const entries = Object.entries(params as Record<string, unknown>)
    if (entries.length > 32 || !entries.every(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) && ok(v))) {
      throw new MemorySqlError('bad_params', 'named params must be up to 32 simple names with string, number or null values')
    }
    return params as Record<string, Param>
  }
  throw new MemorySqlError('bad_params', 'params must be an array or an object')
}

const clampDown = (v: number | undefined, max: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), max) : max)

/** Run one checked query in a child process. Throws MemorySqlError. */
export async function runMemorySql(opts: RunMemorySqlOptions): Promise<MemorySqlResult> {
  const started = Date.now()
  const ref = toMemoryFileRef({ kind: 'workspace', workspace: opts.workspace }) as { kind: 'workspace'; workspace: string }
  const params = checkParams(opts.params)
  const text = checkMemorySqlText(opts.sql)
  if (!text.ok) throw new MemorySqlError(text.code, text.reason)
  const sql = opts.sql as string
  const file = memoryFilePath(ref)
  // Opening the reader (no caller SQL) also replays any purge ledger rows on a
  // file this process has not opened yet, before the child reads it.
  const reader = openMemoryReader(ref)
  if (!reader) {
    return {
      workspace: ref.workspace, columns: [], rows: [], row_count: 0, truncated: false, truncated_by: null,
      ms: Date.now() - started, note: 'This workspace has no memory log yet, so there are no rows.',
    }
  }
  reader.close()
  const timeoutMs = clampDown(opts.timeoutMs, MEMORY_SQL_LIMITS.timeoutMs)
  // The plan check (layer 2) runs in the child too, on its read-only handle:
  // the server process never compiles the caller's SQL (obj 902541).
  const job = {
    file,
    sql,
    rules: memorySqlPlanRules(sql),
    params,
    maxRows: clampDown(opts.maxRows, MEMORY_SQL_LIMITS.maxRows),
    maxBytes: clampDown(opts.maxBytes, MEMORY_SQL_LIMITS.maxBytes),
  }
  const out = await new Promise<Record<string, unknown>>((resolve, reject) => {
    // Bare node, empty env except PATH: the child never sees a secret. On Linux
    // prlimit caps the child's address space first (argument array, no shell) and
    // does not start node if it cannot, so a cap that did not apply never runs a query.
    let cmd: { command: string; args: string[] }
    try {
      cmd = memorySqlChildCommand(['--max-old-space-size=96', RUNNER])
    } catch (err) {
      reject(err)
      return
    }
    const child = spawn(cmd.command, cmd.args, { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '' } })
    let stdout = ''
    let settled = false
    const stdoutCap = job.maxBytes * 2 + 64 * 1024
    const done = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn() } }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      done(() => reject(new MemorySqlError('timeout', `The query ran longer than ${timeoutMs} ms and was stopped`, 408)))
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c: string) => {
      stdout += c
      if (stdout.length > stdoutCap) {
        child.kill('SIGKILL')
        done(() => reject(new MemorySqlError('runner_error', 'The query returned too much data', 500)))
      }
    })
    child.stderr.resume()
    child.on('error', err => done(() => reject(new MemorySqlError('runner_error', `memory_sql runner failed to start: ${err.message}`, 500))))
    child.on('close', () => done(() => {
      try { resolve(JSON.parse(stdout) as Record<string, unknown>) } catch {
        reject(new MemorySqlError('runner_error', 'memory_sql runner exited without a result', 500))
      }
    }))
    child.stdin.on('error', () => { /* child died early; close handler reports it */ })
    child.stdin.end(JSON.stringify(job))
  })
  if (out.ok !== true) {
    const code = (typeof out.code === 'string' ? out.code : 'runner_error') as MemorySqlErrorCode
    throw new MemorySqlError(code, typeof out.error === 'string' ? out.error : 'query failed', code === 'runner_error' ? 500 : 400)
  }
  return {
    workspace: ref.workspace,
    columns: out.columns as string[],
    rows: out.rows as unknown[][],
    row_count: out.row_count as number,
    truncated: out.truncated === true,
    truncated_by: (out.truncated_by as 'rows' | 'bytes' | null) ?? null,
    ms: Date.now() - started,
  }
}
