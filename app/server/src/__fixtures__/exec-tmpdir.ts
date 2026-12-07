import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'

export interface MkdtempExecOptions {
  /**
   * Write `{"type":"commonjs"}` to `package.json` inside the created dir so
   * extensionless Node stub scripts using `require()` still load as CommonJS
   * when the fallback directory lands inside a `"type": "module"` workspace.
   */
  commonjs?: boolean
}

function isDirExecutable(dir: string): boolean {
  const probe = path.join(dir, '.cc-exec-probe')
  try {
    fs.writeFileSync(probe, '#!/bin/sh\nprintf ok\n', { mode: 0o755 })
    fs.chmodSync(probe, 0o755)
    const r = spawnSync(probe, [], { encoding: 'utf8' })
    return !r.error && r.status === 0 && r.stdout === 'ok'
  } catch {
    return false
  } finally {
    try { fs.rmSync(probe, { force: true }) } catch { /* best-effort */ }
  }
}

/**
 * Create a temporary directory from which executable scripts can actually be
 * spawned. Tries `os.tmpdir()` first; when `/tmp` (or `TMPDIR`) is mounted
 * `noexec` (as in jailed worker/reviewer sandboxes), falls back to a
 * dot-prefixed directory under `process.cwd()` (ignored by `.gitignore`) and
 * finally `os.homedir()`.
 */
export function mkdtempExec(prefix: string, opts: MkdtempExecOptions = {}): string {
  const candidates: Array<{ base: string; dirPrefix: string }> = [
    { base: os.tmpdir(), dirPrefix: prefix },
    { base: process.cwd(), dirPrefix: `.cc-test-exec-${prefix}` },
  ]
  try {
    const home = os.homedir()
    if (home && home !== process.cwd() && home !== os.tmpdir()) {
      candidates.push({ base: home, dirPrefix: `.cc-test-exec-${prefix}` })
    }
  } catch { /* no homedir */ }

  for (const { base, dirPrefix } of candidates) {
    let dir: string | null = null
    try {
      dir = fs.mkdtempSync(path.join(base, dirPrefix))
      if (isDirExecutable(dir)) {
        if (opts.commonjs) {
          fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}')
        }
        return dir
      }
    } catch {
      /* candidate not writable — try next */
    }
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
  throw new Error(`mkdtempExec(${prefix}): no executable temp directory found (tried os.tmpdir(), cwd, homedir)`)
}
