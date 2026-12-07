/**
 * The okit CLI runner (`~/ai-workspace/scripts/okit`, or `$OKIT_BIN`).
 *
 * Moved out of routes/internal-operationkit.ts (obj 902489, audit F25) so the
 * workflow builder (a service) can run okit without importing a route module.
 * The routes still shell out through this one function, so the terminal path and
 * the API path cannot drift apart.
 */
import { execFile } from 'child_process'
import fs from 'fs'
import path from 'path'
import { AI_WORKSPACE_DIR } from '../config.js'

const OKIT_TIMEOUT_MS = 60_000
/** The merged inventory is ~80 skills of prose; give stdout real headroom. */
const OKIT_MAX_BUFFER = 32 * 1024 * 1024

export function workspaceRoot(): string {
  return process.env.AI_WORKSPACE || AI_WORKSPACE_DIR
}

export function okitBin(): string {
  return process.env.OKIT_BIN || path.join(workspaceRoot(), 'scripts', 'okit')
}

export interface OkitResult {
  code: number
  stdout: string
  stderr: string
}

/** Run the okit CLI. Never throws on a non-zero exit — the exit code is data. */
export function runOkit(args: string[], stdin?: string): Promise<OkitResult> {
  return new Promise((resolve, reject) => {
    const bin = okitBin()
    if (!fs.existsSync(bin)) {
      reject(new Error(`okit CLI not found at ${bin}`))
      return
    }
    const child = execFile(
      bin,
      args,
      { timeout: OKIT_TIMEOUT_MS, maxBuffer: OKIT_MAX_BUFFER, env: { ...process.env, AI_WORKSPACE: workspaceRoot() } },
      (err, stdout, stderr) => {
        // execFile reports a non-zero exit as an error carrying `code`. okit uses
        // exit 1 to mean "invalid", which is a normal answer, not a failure.
        const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 0
        if (err && typeof (err as { code?: unknown }).code !== 'number') {
          reject(err)
          return
        }
        resolve({ code, stdout, stderr })
      }
    )
    if (stdin !== undefined) {
      child.stdin?.end(stdin)
    }
  })
}
