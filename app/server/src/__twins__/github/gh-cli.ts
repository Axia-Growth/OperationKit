/**
 * `gh` CLI → GitHub twin adapter (obj 902048).
 *
 * The server reaches GitHub almost entirely through `execFile('gh', args)`
 * (~44 call sites), and `gh` has no "use this base URL" switch for github.com.
 * So in a headless test the twin stands in for the BINARY: the test routes the
 * `gh` argv here (via `vi.mock('child_process')`, see `installGhTwin` in
 * `harness.ts`) and this module turns it into an HTTP call against the twin's
 * REST routes, then prints what `gh` would print.
 *
 * Supported (grows one command at a time, as follow-up cards need it):
 *   gh api <path> [--method M | -X M] [-f k=v | -F k=v]... [--paginate] [--jq EXPR] [-H h]
 *   gh pr view <n|url|branch> [--repo R] --json f1,f2 [--jq EXPR]
 *   gh pr list [--repo R] [--head B] [--state S] --json f1,f2 [--jq EXPR]
 *
 * Anything else throws `unsupported gh command` and is recorded on the twin's
 * `unhandled` list — so a test fails loudly instead of the app silently getting
 * "no data" (which is what a real missing `gh` looks like to most callers).
 */
import type { GithubTwin } from './github-twin.js'

export type GhRunner = (args: string[]) => Promise<string>

interface Parsed {
  positional: string[]
  flags: Record<string, string[]>
}

const BOOL_FLAGS = new Set(['--paginate', '--silent', '-i', '--include'])

function parseArgs(args: string[]): Parsed {
  const positional: string[] = []
  const flags: Record<string, string[]> = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('-')) {
      const eq = a.indexOf('=')
      if (a.startsWith('--') && eq > 0) {
        ;(flags[a.slice(0, eq)] ??= []).push(a.slice(eq + 1))
      } else if (BOOL_FLAGS.has(a)) {
        ;(flags[a] ??= []).push('true')
      } else {
        ;(flags[a] ??= []).push(args[i + 1] ?? '')
        i++
      }
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

/**
 * The tiny jq subset the server's `gh --jq` calls use:
 * `.`, `.a.b`, `.[]`, `.[].a.b`, `.[0].a`, `length`. Unknown → throw.
 */
export function applyJq(data: unknown, expr: string): string {
  const e = expr.trim()
  const emit = (v: unknown) => (typeof v === 'string' ? v : v === undefined ? 'null' : JSON.stringify(v))
  if (e === 'length') return String(Array.isArray(data) ? data.length : Object.keys((data as object) ?? {}).length)
  if (e === '.') return emit(data)
  const m = e.match(/^(\.\[(\d*)\])?((?:\.[A-Za-z_]\w*)*)$/)
  if (!m || (!m[1] && !m[3])) throw new Error(`github-twin gh adapter: unsupported jq expression ${JSON.stringify(expr)}`)
  const path = m[3] ? m[3].slice(1).split('.') : []
  const dig = (v: unknown) => path.reduce<unknown>((acc, k) => (acc as Record<string, unknown> | null)?.[k], v)
  if (m[1] === undefined) return emit(dig(data))
  if (!Array.isArray(data)) throw new Error('github-twin gh adapter: jq .[] on a non-array')
  if (m[2] !== '') return emit(dig(data[Number(m[2])]))
  return data.map((v) => emit(dig(v))).join('\n')
}

/** `gh pr view --json` field names → values, from the twin's REST shape. */
function prFields(repo: string, pr: ReturnType<GithubTwin['pullJson']>, files: string[]): Record<string, unknown> {
  return {
    number: pr.number,
    url: pr.html_url,
    title: pr.title,
    body: pr.body,
    state: pr.merged ? 'MERGED' : pr.state === 'open' ? 'OPEN' : 'CLOSED',
    isDraft: pr.draft,
    headRefName: pr.head.ref,
    headRefOid: pr.head.sha,
    baseRefName: pr.base.ref,
    mergedAt: pr.merged_at,
    mergeCommit: pr.merge_commit_sha ? { oid: pr.merge_commit_sha } : null,
    mergeable: pr.state === 'open' ? 'MERGEABLE' : 'UNKNOWN',
    mergeStateStatus: pr.state === 'open' ? 'CLEAN' : 'UNKNOWN',
    author: { login: pr.user.login },
    files: files.map((path) => ({ path })),
    headRepository: { name: repo.split('/')[1] },
    createdAt: pr.created_at,
    updatedAt: pr.updated_at,
  }
}

function pick(obj: Record<string, unknown>, fields: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of fields.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!(f in obj)) throw new Error(`github-twin gh adapter: unsupported --json field ${f}`)
    out[f] = obj[f]
  }
  return out
}

export function createGhRunner(twin: GithubTwin, opts: { defaultRepo?: string } = {}): GhRunner {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${twin.baseUrl}/${path.replace(/^\//, '')}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    if (res.status >= 400) {
      // Same shape as gh's own failure: non-zero exit, message on stderr.
      const err = new Error(`gh: ${text} (HTTP ${res.status})`) as Error & { code: number; stderr: string }
      err.code = 1
      err.stderr = text
      throw err
    }
    return text ? (JSON.parse(text) as unknown) : null
  }

  const unsupported = (args: string[]): never => {
    twin.unhandled.push(`gh ${args.join(' ')}`)
    throw new Error(`github-twin gh adapter: unsupported gh command: gh ${args.join(' ')}`)
  }

  const resolvePr = async (ref: string, repoFlag?: string): Promise<{ repo: string; pr: ReturnType<GithubTwin['pullJson']> }> => {
    const url = ref.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/)
    const repo = url ? url[1] : repoFlag ?? opts.defaultRepo
    if (!repo) throw new Error('github-twin gh adapter: no --repo and no default repo')
    if (url || /^\d+$/.test(ref)) {
      const n = url ? url[2] : ref
      return { repo, pr: (await call('GET', `repos/${repo}/pulls/${n}`)) as ReturnType<GithubTwin['pullJson']> }
    }
    const list = (await call('GET', `repos/${repo}/pulls?state=all&head=${encodeURIComponent(ref)}`)) as Array<ReturnType<GithubTwin['pullJson']>>
    if (!list.length) {
      const err = new Error(`no pull requests found for branch "${ref}"`) as Error & { code: number }
      err.code = 1
      throw err
    }
    return { repo, pr: list[0] }
  }

  const filesOf = async (repo: string, n: number) =>
    ((await call('GET', `repos/${repo}/pulls/${n}/files`)) as Array<{ filename: string }>).map((f) => f.filename)

  return async (args: string[]): Promise<string> => {
    const [cmd, sub] = args
    if (cmd === 'api') {
      const { positional, flags } = parseArgs(args.slice(1))
      const path = positional[0]
      if (!path || path === 'graphql') return unsupported(args)
      const method = (flags['--method']?.[0] ?? flags['-X']?.[0] ?? (flags['-f'] || flags['-F'] ? 'POST' : 'GET')).toUpperCase()
      let body: Record<string, unknown> | undefined
      for (const kv of [...(flags['-f'] ?? []), ...(flags['-F'] ?? []), ...(flags['--field'] ?? []), ...(flags['--raw-field'] ?? [])]) {
        const i = kv.indexOf('=')
        ;(body ??= {})[kv.slice(0, i)] = kv.slice(i + 1)
      }
      const data = await call(method, path, body)
      const jq = flags['--jq']?.[0] ?? flags['-q']?.[0]
      return jq ? applyJq(data, jq) : JSON.stringify(data)
    }
    if (cmd === 'pr' && (sub === 'view' || sub === 'list')) {
      const { positional, flags } = parseArgs(args.slice(2))
      const fields = flags['--json']?.[0]
      if (!fields) return unsupported(args)
      const jq = flags['--jq']?.[0] ?? flags['-q']?.[0]
      const repoFlag = flags['--repo']?.[0] ?? flags['-R']?.[0]
      if (sub === 'view') {
        const { repo, pr } = await resolvePr(positional[0] ?? '', repoFlag)
        const out = pick(prFields(repo, pr, fields.includes('files') ? await filesOf(repo, pr.number) : []), fields)
        return jq ? applyJq(out, jq) : JSON.stringify(out)
      }
      const repo = repoFlag ?? opts.defaultRepo
      if (!repo) return unsupported(args)
      const state = (flags['--state']?.[0] ?? 'open').toLowerCase()
      const head = flags['--head']?.[0]
      const qs = new URLSearchParams({ state: state === 'merged' ? 'closed' : state })
      if (head) qs.set('head', head)
      let list = (await call('GET', `repos/${repo}/pulls?${qs}`)) as Array<ReturnType<GithubTwin['pullJson']>>
      if (state === 'merged') list = list.filter((p) => p.merged)
      const out: Array<Record<string, unknown>> = []
      for (const pr of list) out.push(pick(prFields(repo, pr, fields.includes('files') ? await filesOf(repo, pr.number) : []), fields))
      return jq ? applyJq(out, jq) : JSON.stringify(out)
    }
    return unsupported(args)
  }
}

