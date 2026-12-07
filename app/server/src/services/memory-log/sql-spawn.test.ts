/**
 * memory_sql's child is started under `prlimit --as` with an ARGUMENT ARRAY: no
 * shell, no command string (obj 902562, CodeQL js/shell-command-injection-from-environment).
 * The limit (env CC_MEMORY_SQL_VMEM_KB, KiB) is checked as an integer and passed as
 * bytes; when the cap cannot be applied the query does not run (fail closed).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const spawnCalls: unknown[][] = []
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  return { ...real, spawn: (...args: unknown[]) => { spawnCalls.push(args); return (real.spawn as (...a: unknown[]) => unknown)(...args) } }
})

const { appendEvents, closeMemoryStore } = await import('./store.js')
const { runMemorySql, memorySqlChildCommand, prlimitBinary, MemorySqlError } = await import('./sql.js')

let TMP = ''
const prev = { dir: process.env.CC_MEMORY_DIR, vmem: process.env.CC_MEMORY_SQL_VMEM_KB }
beforeAll(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memlog-spawn-'))
  process.env.CC_MEMORY_DIR = TMP
  appendEvents('alpha', [{ uid: 'e:1', occurred_at: '2026-12-01T00:00:00Z', kind: 'activity.progress', actor_type: 'worker', card_id: 1, title: 't', body: 'b' }])
})
afterAll(() => {
  closeMemoryStore()
  for (const [k, v] of [['CC_MEMORY_DIR', prev.dir], ['CC_MEMORY_SQL_VMEM_KB', prev.vmem]] as const) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe.runIf(process.platform === 'linux')('memory_sql child spawn', () => {
  it('spawns prlimit directly (no shell) with the cap in bytes, then node', async () => {
    process.env.CC_MEMORY_SQL_VMEM_KB = '1048577'
    const r = await runMemorySql({ workspace: 'alpha', sql: 'SELECT count(*) FROM events' })
    expect(r.rows).toEqual([[1]])
    const call = spawnCalls.at(-1) as [string, string[], { shell?: unknown }]
    expect(['/usr/bin/prlimit', '/bin/prlimit']).toContain(call[0])
    expect(call[1].slice(0, 3)).toEqual([`--as=${1048577 * 1024}`, '--', process.execPath])
    expect(call[1]).not.toContain('-c')
    expect(call[2].shell).toBeUndefined()
  })

  it('a non-integer env value never reaches the child (falls back to the default)', async () => {
    process.env.CC_MEMORY_SQL_VMEM_KB = '1048576; touch /tmp/pwned-902541'
    await runMemorySql({ workspace: 'alpha', sql: 'SELECT 1 FROM events' })
    const call = spawnCalls.at(-1) as [string, string[]]
    expect(call[1][0]).toBe(`--as=${1048576 * 1024}`)
    expect(fs.existsSync('/tmp/pwned-902541')).toBe(false)
  })

  it('the cap really applies inside the child', async () => {
    process.env.CC_MEMORY_SQL_VMEM_KB = '1048576'
    const { command, args } = memorySqlChildCommand(['-e', "process.stdout.write(require('fs').readFileSync('/proc/self/limits','utf8'))"])
    const { execFileSync } = await import('node:child_process')
    const limits = execFileSync(command, args, { encoding: 'utf8' })
    expect(limits).toMatch(/Max address space\s+1073741824\s+1073741824\s+bytes/)
  })

  it('fails closed: no prlimit means the query is refused, not run uncapped', () => {
    expect(() => memorySqlChildCommand(['x'], { platform: 'linux', prlimit: null })).toThrow(MemorySqlError)
    expect(() => memorySqlChildCommand(['x'], { platform: 'linux', prlimit: '/usr/bin/prlimit', vmemKb: Number.NaN })).toThrow(/not run/)
    expect(prlimitBinary(() => false)).toBeNull()
  })

  it('fails closed: when node cannot start under the cap, nothing runs and nothing is printed', async () => {
    // A 1 KiB cap: prlimit applies it, the exec of node then fails, and prlimit exits non-zero.
    const { command, args } = memorySqlChildCommand(['-e', 'process.stdout.write("ran")'], { vmemKb: 1 })
    const { spawnSync } = await import('node:child_process')
    const r = spawnSync(command, args, { encoding: 'utf8' })
    expect(r.status).not.toBe(0)
    expect(r.stdout).toBe('')
  })
})

describe('memory_sql child command off Linux', () => {
  it('runs node directly with the same arguments', () => {
    expect(memorySqlChildCommand(['--max-old-space-size=96', 'r.mjs'], { platform: 'darwin' })).toEqual({ command: process.execPath, args: ['--max-old-space-size=96', 'r.mjs'] })
  })
})
