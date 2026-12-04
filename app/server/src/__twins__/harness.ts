/**
 * Digital-twin test harness glue (obj 902048).
 *
 * Three seams, all test-only — the production server is not changed:
 *
 *  1. `twinExecFile` — a drop-in for `child_process.execFile`. A test installs it
 *     with `vi.mock('child_process')` + `vi.mock('node:child_process')`. `gh` goes
 *     to the GitHub twin's CLI adapter; every other binary (git, tmux, docker,
 *     claude…) fails fast and is recorded in `blockedCommands`, so a headless
 *     test never shells out to the real world.
 *  2. `guardNetwork()` — wraps global `fetch` so only loopback (the app under
 *     test and the twins) is reachable. Anything else is refused and recorded
 *     in `blockedFetches`. No real credential is needed, and none can leak.
 *  3. `WorkerTwin` — stands in for a worker session. The real poller learns a
 *     jailed session is alive from `docker ps` (here: `running`) and reads its
 *     transcript from `$CC_JAIL_HOME_ROOT/<sid>/.cc/<sid>.jsonl`; the twin
 *     writes exactly those, so `pollActiveSessions()` runs unmodified.
 */
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { EventEmitter } from 'node:events'
import type { GhRunner } from './github/gh-cli.js'

// ── 1. execFile ─────────────────────────────────────────────────────────────

let ghRunner: GhRunner | null = null
export const blockedCommands: string[] = []
export const ghCalls: string[][] = []

let inflight = 0

export function setGhRunner(r: GhRunner | null): void {
  ghRunner = r
}

/**
 * Resolve once no `gh` call is in flight. The poller fires some GitHub writes
 * without awaiting them (e.g. the `harness/test-agent` commit status); a test
 * waits here before it asserts on the twin's state.
 */
export async function idle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setImmediate(r))
    while (inflight > 0) await new Promise((r) => setTimeout(r, 5))
  }
}

type ExecCb = (err: Error | null, stdout: string, stderr: string) => void

function fakeChild(): EventEmitter & { kill: () => boolean; pid: number } {
  const c = new EventEmitter() as EventEmitter & { kill: () => boolean; pid: number }
  c.kill = () => true
  c.pid = 0
  return c
}

export function twinExecFile(file: string, ...rest: unknown[]): ReturnType<typeof fakeChild> {
  const cb = rest.find((a): a is ExecCb => typeof a === 'function')
  const args = (Array.isArray(rest[0]) ? rest[0] : []) as string[]
  const child = fakeChild()
  const done = (err: Error | null, out: string, errOut: string) => {
    setImmediate(() => {
      cb?.(err, out, errOut)
      child.emit('exit', err ? 1 : 0)
      child.emit('close', err ? 1 : 0)
    })
  }
  if (path.basename(file) === 'gh' && ghRunner) {
    ghCalls.push(args)
    inflight += 1
    ghRunner(args).then(
      (out) => { inflight -= 1; done(null, out, '') },
      (e: Error & { stderr?: string }) => { inflight -= 1; done(e, '', e.stderr ?? e.message) },
    )
  } else {
    blockedCommands.push([file, ...args].join(' '))
    const e = Object.assign(new Error(`twin harness: ${file} is not available in a headless test`), { code: 'ENOENT' })
    done(e, '', e.message)
  }
  return child
}

// `promisify(execFile)` resolves {stdout, stderr} on the real function; keep that.
;(twinExecFile as unknown as Record<symbol, unknown>)[promisify.custom] = (file: string, args: string[] = [], opts?: unknown) =>
  new Promise((resolve, reject) => {
    twinExecFile(file, args, opts ?? {}, (err: Error | null, stdout: string, stderr: string) =>
      err ? reject(Object.assign(err, { stdout, stderr })) : resolve({ stdout, stderr }),
    )
  })

// ── 2. network guard ──────────────────────────────────────────────────────────

export const blockedFetches: string[] = []

export function guardNetwork(): () => void {
  const real = globalThis.fetch
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return real(input, init)
    blockedFetches.push(`${init?.method ?? 'GET'} ${url.origin}${url.pathname}`)
    throw new TypeError(`twin harness: outbound fetch to ${url.origin} refused (no real services in a headless test)`)
  }) as typeof fetch
  return () => {
    globalThis.fetch = real
  }
}

// ── 3. worker twin ────────────────────────────────────────────────────────────

const J = (o: unknown) => JSON.stringify(o)

export class WorkerTwin {
  readonly running = new Set<string>()
  readonly started: number[] = []
  private n = 0

  constructor(private dirs: { jailHomeRoot: string; transcriptDir: string }) {}

  /** What `startSession` returns: a session id, now "running" in its jail. */
  start(objectiveId: number): string {
    this.n += 1
    const sid = `cc-${objectiveId}-twin${this.n}`
    this.started.push(objectiveId)
    this.running.add(sid)
    this.transcript(sid, [])
    return sid
  }

  /** The `docker ps` answer the poller reads (one session id per line). */
  ps(): string {
    return [...this.running].join('\n')
  }

  /** The session did real work (a tool call) and ended with a result line. */
  finish(sid: string, summary: string): void {
    this.transcript(sid, [
      J({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'gh pr create' } }] } }),
      J({ type: 'result', subtype: 'success', is_error: false, result: summary, duration_ms: 120_000, session_id: sid, uuid: `r-${sid}` }),
    ])
    this.running.delete(sid)
  }

  private transcript(sid: string, lines: string[]): void {
    const dir = path.join(this.dirs.jailHomeRoot, sid, '.cc')
    fs.mkdirSync(dir, { recursive: true })
    const p = path.join(dir, `${sid}.jsonl`)
    fs.writeFileSync(p, lines.length ? lines.join('\n') + '\n' : '')
    const canonical = path.join(this.dirs.transcriptDir, `${sid}.jsonl`)
    fs.rmSync(canonical, { force: true })
    fs.symlinkSync(p, canonical)
  }
}
