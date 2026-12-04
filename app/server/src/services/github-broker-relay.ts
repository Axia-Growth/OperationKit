/**
 * GitHub for card sessions WITHOUT handing the session a GitHub credential
 * (obj 901943, follow-up to obj 901743 / public issue #136).
 *
 * Before this, `/api/session-broker/github/git-credential` and `/github/token`
 * returned the owner's raw PAT to any live session that asked: scoped per
 * request to the card's repos, but once a session holds the PAT it can use it
 * on every repo and endpoint the PAT reaches, for as long as the PAT lives.
 * Google never worked that way: the refresh token stays on the host and the
 * broker makes the Google calls. GitHub now gets the same treatment:
 *
 *   git — a smart-HTTP RELAY. The session's git rewrites `https://github.com/`
 *     to `<broker>/github/git/` (env-scoped `url.<…>.insteadOf`) and
 *     authenticates to the broker with its own CC_SESSION_TOKEN (the credential
 *     helper answers for the broker origin only). The broker checks the repo
 *     and the owner's connector rules, then forwards ONLY the three smart-HTTP
 *     endpoints (`info/refs`, `git-upload-pack`, `git-receive-pack`) to
 *     github.com for that one repo, adding the credential on the host.
 *
 *   gh — run ON THE HOST. The session's `gh` wrapper sends its argv; the broker
 *     accepts only an allowlisted set of repo-scoped subcommands
 *     (`checkGhArgs`), pins the repo with GH_REPO, and runs the real `gh` in an
 *     empty temp dir with a minimal env that holds the credential. Only gh's
 *     stdout / stderr / exit code go back, with the credential scrubbed out of
 *     both. `gh auth`, `gh extension`, `gh api graphql`, `gh api` outside
 *     `repos/<this repo>/…`, host file reads (`--body-file`, `-F k=@file`,
 *     `--input`) and other-host flags are refused before anything runs.
 *
 * A read-only (AI reviewer) session token gets no push (`git-receive-pack`)
 * and only the read subcommands of gh.
 *
 * Nothing in this module returns, logs or prints a credential.
 */
import { spawn } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { normalizeGithubRepo } from './connector-broker.js'

export type RelayRefusal = { ok: false; status: number; code: string; error: string }

function refuse(status: number, code: string, error: string): RelayRefusal {
  return { ok: false, status, code, error }
}

// ── git smart-HTTP relay ────────────────────────────────────────────────────

export type GitService = 'git-upload-pack' | 'git-receive-pack'

export interface GitRelayTarget {
  ok: true
  repo: string
  /** Path after `<owner>/<repo>.git/` on github.com. */
  suffix: 'info/refs' | GitService
  service: GitService
  /** True when this request can write to the repo (a push). */
  write: boolean
}

/**
 * Parse `<owner>/<repo>[.git]/<endpoint>` (the part after `/github/git/`) plus
 * the method and `service` query. Only the three smart-HTTP endpoints are
 * relayed; LFS, dumb HTTP and anything else are refused.
 */
export function parseGitRelayRequest(
  rest: string,
  method: string,
  serviceQuery: string | undefined,
): GitRelayTarget | RelayRefusal {
  const m = /^([^/]+)\/([^/]+)\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(String(rest || ''))
  if (!m) return refuse(404, 'git_endpoint_not_relayed', 'Only git smart-HTTP fetch and push are relayed for GitHub.')
  const repo = normalizeGithubRepo(`${m[1]}/${m[2]}`)
  if (!repo) return refuse(400, 'repo_required', 'Name the GitHub repository as owner/repo.')
  // The endpoint and service are re-chosen from constants, never copied from
  // the request, so no request text reaches the outbound URL through them.
  if (m[3] === 'info/refs') {
    if (method !== 'GET' && method !== 'HEAD') return refuse(405, 'git_method', 'info/refs is GET only.')
    const service = gitServiceOf(serviceQuery)
    if (!service) return refuse(403, 'git_dumb_http', 'Only the smart-HTTP protocol is relayed.')
    return { ok: true, repo, suffix: 'info/refs', service, write: service === 'git-receive-pack' }
  }
  const service = gitServiceOf(m[3])
  if (!service) return refuse(404, 'git_endpoint_not_relayed', 'Only git smart-HTTP fetch and push are relayed for GitHub.')
  if (method !== 'POST') return refuse(405, 'git_method', `${service} is POST only.`)
  return { ok: true, repo, suffix: service, service, write: service === 'git-receive-pack' }
}

/** The constant service name for `value`, or null. Never returns the input string itself. */
function gitServiceOf(value: string | undefined): GitService | null {
  if (value === 'git-upload-pack') return 'git-upload-pack'
  if (value === 'git-receive-pack') return 'git-receive-pack'
  return null
}

/** Request headers git sends that github.com needs. Never Authorization / Cookie. */
export const GIT_RELAY_PASS_REQUEST = ['content-type', 'accept', 'content-encoding', 'git-protocol', 'user-agent']
/** Response headers passed back to git. Never WWW-Authenticate / Set-Cookie. */
export const GIT_RELAY_PASS_RESPONSE = ['content-type', 'cache-control', 'expires', 'pragma']

/**
 * The github.com URL for a relay target, built from the CONSTANT origin
 * `https://github.com`, the owner and repo names each re-checked and
 * percent-encoded as one path segment (so neither can add a `/`, `..`, `@`,
 * `?` or `#`), and a constant endpoint/service. For a valid `owner/repo` the
 * encoding is a no-op, so the URL is the same one github.com always got.
 */
export function githubGitUrl(t: GitRelayTarget): string {
  const repo = normalizeGithubRepo(t.repo)
  if (!repo) throw new GithubRelayHostError('the repository is not a valid owner/repo')
  const [owner, name] = repo.split('/')
  const service = gitServiceOf(t.service)
  if (!service) throw new GithubRelayHostError('the git service is not relayed')
  const endpoint = t.suffix === 'info/refs' ? 'info/refs' : service
  const query = endpoint === 'info/refs' ? `?service=${service}` : ''
  const href = `${GITHUB_WEB_ORIGIN}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}.git/${endpoint}${query}`
  return assertGithubRelayUrl(href).href
}

/** The Authorization header github.com gets. SERVER-ONLY: never sent to a session. */
export function githubBasicAuth(credential: string): string {
  return `Basic ${Buffer.from(`x-access-token:${credential}`).toString('base64')}`
}

// ── outbound host allowlist (CodeQL js/request-forgery, obj 902147) ─────────

/**
 * The ONLY hosts the relay may send a request to, carrying the owner's
 * credential. Matched exactly against the parsed hostname: no suffix match, so
 * `github.com.evil.example`, `evilgithub.com` and `gist.github.com` are refused.
 */
export const GITHUB_RELAY_ALLOWED_HOSTS: ReadonlySet<string> = new Set(['github.com', 'api.github.com'])

const GITHUB_WEB_ORIGIN = 'https://github.com'
const GITHUB_API_ORIGIN = 'https://api.github.com'

/** How many redirects a GET/HEAD may follow; each hop is re-checked. */
export const GITHUB_RELAY_MAX_REDIRECTS = 5

export class GithubRelayHostError extends Error {
  readonly code = 'github_host_not_allowed'
  constructor(reason: string) {
    super(`GitHub relay refused the outbound URL: ${reason}`)
    this.name = 'GithubRelayHostError'
  }
}

/**
 * Parse and check one outbound URL. Returns the normalised URL when it is
 * `https://github.com/…` or `https://api.github.com/…` on the default port
 * with no userinfo; throws `GithubRelayHostError` for anything else (another
 * host, a look-alike, a raw IPv4/IPv6 address, `user@host`, `http:`, an
 * explicit port, an unparseable string).
 */
export function assertGithubRelayUrl(raw: string | URL): URL {
  let u: URL
  try {
    u = new URL(String(raw))
  } catch {
    throw new GithubRelayHostError('not a valid absolute URL')
  }
  if (u.protocol !== 'https:') throw new GithubRelayHostError(`scheme ${u.protocol} is not https`)
  if (u.username !== '' || u.password !== '') throw new GithubRelayHostError('userinfo is not allowed')
  if (u.port !== '') throw new GithubRelayHostError('an explicit port is not allowed')
  const host = u.hostname.toLowerCase()
  if (!GITHUB_RELAY_ALLOWED_HOSTS.has(host)) throw new GithubRelayHostError(`host ${host || '(empty)'} is not allowed`)
  // Rebuild on the constant origin for that host: only the path and query are
  // carried over (set as properties, so a path such as `//evil.example/x`
  // stays a path on github.com and can never become a new host).
  const out = new URL(host === 'api.github.com' ? GITHUB_API_ORIGIN : GITHUB_WEB_ORIGIN)
  out.pathname = u.pathname
  out.search = u.search
  out.hash = u.hash
  return out
}

export function isGithubRelayUrlAllowed(raw: string | URL): boolean {
  try {
    assertGithubRelayUrl(raw)
    return true
  } catch {
    return false
  }
}

type FetchLike = (url: string, init: RequestInit & { duplex?: 'half' }) => Promise<Response>
let githubFetch: FetchLike | null = null
/** Tests swap the upstream transport; null restores the real fetch. The host guard still runs. */
export function __setGithubFetchForTests(f: FetchLike | null): void {
  githubFetch = f
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * The fetch the relay uses for github.com. Every URL, the first one and every
 * redirect target, must pass `assertGithubRelayUrl` before a request is made.
 * Redirects are never followed by the transport (`redirect: 'manual'`); when
 * the caller asked for `follow`, this follows them itself, re-checking each
 * `Location`, dropping `authorization` if the origin changes, and giving up
 * after `GITHUB_RELAY_MAX_REDIRECTS`. A redirect off the allowlist throws
 * `GithubRelayHostError` and is never requested.
 */
export function githubRelayFetch(): FetchLike {
  const transport: FetchLike = githubFetch ?? ((url, init) => fetch(url, init as RequestInit))
  return async (url, init) => {
    let current = assertGithubRelayUrl(url)
    const follow = (init.redirect ?? 'follow') === 'follow'
    let reqInit: RequestInit & { duplex?: 'half' } = { ...init, redirect: 'manual' }
    for (let hop = 0; ; hop++) {
      const res = await transport(current.href, reqInit)
      if (!REDIRECT_STATUSES.has(res.status)) return res
      if (!follow) return res
      const location = res.headers.get('location')
      if (!location) return res
      try { await res.body?.cancel() } catch { /* ignore */ }
      if (hop >= GITHUB_RELAY_MAX_REDIRECTS) throw new GithubRelayHostError('too many redirects')
      let next: URL
      try {
        next = new URL(location, current)
      } catch {
        throw new GithubRelayHostError('redirect Location is not a valid URL')
      }
      next = assertGithubRelayUrl(next)
      if (next.origin !== current.origin) {
        const headers = new Headers(reqInit.headers)
        headers.delete('authorization')
        reqInit = { ...reqInit, headers }
      }
      if (res.status === 303) reqInit = { ...reqInit, method: reqInit.method === 'HEAD' ? 'HEAD' : 'GET', body: undefined }
      current = next
    }
  }
}

// ── gh on the host ──────────────────────────────────────────────────────────

/** Subcommands a session may run, per command. `read` ones are open to read-only sessions. */
const GH_ALLOWED: Record<string, { read: string[]; write: string[] }> = {
  pr: { read: ['view', 'list', 'checks', 'diff'], write: ['create', 'comment', 'edit', 'ready', 'close', 'reopen', 'review', 'merge'] },
  issue: { read: ['view', 'list'], write: ['create', 'comment', 'edit', 'close', 'reopen'] },
  run: { read: ['list', 'view'], write: ['rerun', 'cancel'] },
  workflow: { read: ['list', 'view'], write: [] },
  repo: { read: ['view'], write: [] },
  release: { read: ['list', 'view'], write: [] },
  label: { read: ['list'], write: [] },
}

/** pr subcommands that fall back to the CURRENT BRANCH when no PR is named. */
const PR_BRANCH_DEFAULT = new Set(['view', 'checks', 'diff', 'comment', 'edit', 'ready', 'close', 'reopen', 'review', 'merge'])

/**
 * Flags whose next token is a VALUE in EVERY allowed subcommand, so that token
 * is not a positional. Security rule: a flag that is a switch anywhere (e.g.
 * `-c` = --comments in `pr view`, `-s` = --squash in `pr merge`, `-i` =
 * --include in `gh api`) must NOT be here, or the token after it would be
 * hidden from the repo checks while gh reads it as the target. Unknown flags
 * are treated as switches; `--flag=value` is always self-contained.
 */
const VALUE_FLAGS = new Set([
  '-R', '--repo', '-b', '--body', '-t', '--title', '--template', '-B', '--base', '-H', '--head', '--header',
  '-l', '--label', '--add-label', '--remove-label', '--assignee', '--add-assignee', '--remove-assignee',
  '--reviewer', '--add-reviewer', '--remove-reviewer', '--milestone', '-p', '--project',
  '--add-project', '--remove-project', '-q', '--jq', '--json', '-L', '--limit', '--state', '-S', '--search',
  '-A', '--author', '--app', '-X', '--method', '-f', '--raw-field', '--field', '--subject',
  '--match-head-commit', '--commit', '--workflow', '--user', '--event', '--job',
  '--attempt', '--status', '--created', '--cache', '--interval', '--author-email', '--preview',
])
/** `gh api` has its own short flags (`-i` is a switch there, `-F` a field). */
const API_VALUE_FLAGS = new Set([
  '-X', '--method', '-f', '--raw-field', '-F', '--field', '-H', '--header', '-q', '--jq', '-t', '--template',
  '-p', '--preview', '--cache',
])
/** Free-text values (a PR body may link to another repo); every other token is URL-checked. */
const TEXT_VALUE_FLAGS = new Set(['-b', '--body', '-t', '--title', '--subject', '-q', '--jq', '--template', '-f', '--raw-field', '-F', '--field'])

/** Flags refused on every gh command. */
const GH_REFUSED_FLAGS: Record<string, string> = {
  '--hostname': 'gh may only talk to github.com for this card.',
  '--web': 'There is no browser in a card session.',
  '--input': 'gh would read a file on the host; pass the data inline.',
  '--body-file': 'Use the gh wrapper (it inlines the file), or pass --body.',
  '--fill': 'There is no checkout on the host; pass --title and --body.',
  '--fill-first': 'There is no checkout on the host; pass --title and --body.',
  '--fill-verbose': 'There is no checkout on the host; pass --title and --body.',
  '--recover': 'gh would read a file on the host.',
  '--admin': "bypassing branch protection with the card owner's rights is not allowed from a session.",
}

export interface GhContext {
  /** The repo the session is working in (its `origin`), if it sent one. */
  repo?: string | null
  /** The session's current branch, for `pr create` / `pr view` with no PR named. */
  branch?: string | null
  readOnly?: boolean
}

export type GhPlan = { ok: true; repo: string; argv: string[] } | RelayRefusal

function flagName(tok: string): string {
  const i = tok.indexOf('=')
  return tok.startsWith('--') && i > 0 ? tok.slice(0, i) : tok
}

const GITHUB_URL_RE = /github\.com[/:]/i

/**
 * Decide whether a session's gh argv may run on the host, and the exact argv
 * that will. Pure: no I/O. The caller still checks the repo against the card
 * (`brokerGithubCredential`) before running anything.
 */
export function checkGhArgs(args: string[], ctx: GhContext = {}): GhPlan {
  if (!Array.isArray(args) || args.length === 0) return refuse(400, 'gh_args_required', 'No gh command given.')
  if (args.length > 200 || args.some(a => typeof a !== 'string' || a.length > 1_000_000 || a.includes('\0'))) {
    return refuse(400, 'gh_args_invalid', 'gh arguments are malformed or too large.')
  }

  // The command decides which short flags take a value (gh api differs).
  let cmd0: string | undefined
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-R' || args[i] === '--repo') { i++; continue }
    if (!args[i].startsWith('-')) { cmd0 = args[i]; break }
  }
  const valueFlags = cmd0 === 'api' ? API_VALUE_FLAGS : VALUE_FLAGS

  // Pass 1: pull out -R/--repo and refused flags; mark which tokens are values.
  let repoArg: string | null = null
  const kept: string[] = []
  const valueOf: (string | null)[] = []
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]
    if (tok === '--') return refuse(400, 'gh_args_invalid', 'A bare `--` is not supported through the broker.')
    const name = flagName(tok)
    if (name === '-R' || name === '--repo') {
      const v = tok.includes('=') && tok.startsWith('--') ? tok.slice(tok.indexOf('=') + 1) : args[++i]
      if (v === undefined) return refuse(400, 'repo_required', 'Name the GitHub repository as owner/repo.')
      repoArg = v
      continue
    }
    if (/^-R./.test(tok)) { repoArg = tok.slice(2); continue }
    if (GH_REFUSED_FLAGS[name] !== undefined) return refuse(403, 'gh_flag_not_allowed', `${name} is not allowed: ${GH_REFUSED_FLAGS[name]}`)
    if (cmd0 !== 'api' && (tok === '-F' || tok.startsWith('-F') || tok === '-T' || name === '--template-file')) {
      return refuse(403, 'gh_flag_not_allowed', `${tok.slice(0, 2)} would make gh read a file on the host; pass --body (the gh wrapper inlines --body-file).`)
    }
    if (tok === '-w' && cmd0 !== 'run' && cmd0 !== 'workflow') {
      return refuse(403, 'gh_flag_not_allowed', '-w (--web) is not allowed: there is no browser in a card session.')
    }
    kept.push(tok)
    valueOf.push(null)
    if (tok.startsWith('-') && !tok.includes('=') && valueFlags.has(tok) && i + 1 < args.length) {
      kept.push(args[++i])
      valueOf.push(tok)
    }
  }
  const isValue = valueOf.map(v => v !== null)

  const repo = normalizeGithubRepo(repoArg ?? ctx.repo ?? '')
  if (!repo) {
    return refuse(400, 'repo_required', 'Could not tell which GitHub repo this is for: pass --repo owner/repo or run gh inside the checkout.')
  }

  const positionals = kept.map((t, i) => ({ t, i })).filter(({ t, i }) => !isValue[i] && !t.startsWith('-'))
  const cmd = positionals[0]?.t
  if (!cmd) return refuse(400, 'gh_args_required', 'No gh command given.')
  if (cmd !== 'api' && positionals[1]?.t === 'create' && kept.some((t, i) => !isValue[i] && flagName(t) === '--template')) {
    return refuse(403, 'gh_flag_not_allowed', '--template on create would make gh read a template file; pass --body.')
  }

  // Any github.com URL outside a free-text value must be THIS repo: gh would
  // otherwise act on the repo in the URL and ignore GH_REPO.
  for (let i = 0; i < kept.length; i++) {
    if (valueOf[i] !== null && TEXT_VALUE_FLAGS.has(valueOf[i] as string)) continue
    const t = kept[i]
    const inline = t.startsWith('--') && t.includes('=')
    if (inline && TEXT_VALUE_FLAGS.has(flagName(t))) continue
    const v = inline ? t.slice(t.indexOf('=') + 1) : t
    if (GITHUB_URL_RE.test(v) && normalizeGithubRepo(v.replace(/^.*?github\.com[/:]/i, '')) !== repo) {
      return refuse(403, 'repo_out_of_scope', 'That GitHub URL is not the repo this card is using.')
    }
  }

  if (cmd === 'api') return planGhApi(kept, isValue, positionals, repo, !!ctx.readOnly)

  const allowed = GH_ALLOWED[cmd]
  const sub = positionals[1]?.t
  if (!allowed) {
    return refuse(403, 'gh_command_not_allowed', `gh ${cmd} is not available through the broker. Allowed: ${allowedList()}.`)
  }
  if (!sub || (!allowed.read.includes(sub) && !allowed.write.includes(sub))) {
    return refuse(403, 'gh_command_not_allowed', `gh ${cmd} ${sub ?? ''} is not available through the broker. Allowed: ${allowedList()}.`.replace('  ', ' '))
  }
  if (ctx.readOnly && !allowed.read.includes(sub)) {
    return refuse(403, 'read_only_session', `This is a read-only (reviewer) session: gh ${cmd} ${sub} is refused.`)
  }
  if (cmd === 'repo' && positionals[2] && normalizeGithubRepo(positionals[2].t) !== repo) {
    return refuse(403, 'repo_out_of_scope', 'gh repo view may only name the repo this card is using.')
  }

  const argv = [...kept]
  const branch = cleanBranch(ctx.branch)
  if (cmd === 'pr' && sub === 'create' && branch && !kept.some(t => ['-H', '--head'].includes(flagName(t)))) {
    argv.push('--head', branch)
  }
  if (cmd === 'pr' && PR_BRANCH_DEFAULT.has(sub) && branch && positionals.length === 2) {
    // No PR named: the host has no checkout, so name the session's branch.
    argv.splice(positionals[1].i + 1, 0, branch)
  }
  return { ok: true, repo, argv }
}

function cleanBranch(b: string | null | undefined): string | null {
  const s = String(b ?? '').trim()
  if (!s || s === 'HEAD' || s.startsWith('-') || s.length > 255 || /[\s~^:?*[\\\0]/.test(s)) return null
  return s
}

function allowedList(): string {
  const parts = Object.entries(GH_ALLOWED).map(([c, s]) => `${c} ${[...s.read, ...s.write].join('|')}`)
  return [...parts, 'api repos/<this repo>/…'].join('; ')
}

function planGhApi(
  kept: string[],
  isValue: boolean[],
  positionals: { t: string; i: number }[],
  repo: string,
  readOnly: boolean,
): GhPlan {
  if (positionals.length !== 2) return refuse(400, 'gh_api_path', 'gh api needs exactly one endpoint path.')
  const raw = positionals[1].t
  if (raw === 'graphql') {
    return refuse(403, 'gh_api_graphql', 'gh api graphql is not repo-scoped, so it is not available through the broker. Use a REST path under repos/<this repo>/.')
  }
  const [owner, name] = repo.split('/')
  const p = raw.replace(/\{owner\}/g, owner).replace(/\{repo\}/g, name).replace(/^\/+/, '')
  if (/:\/\/|\\|%2e|%2f|%5c/i.test(p) || p.split(/[/?#]/).some(seg => seg === '..' || seg === '.')) {
    return refuse(403, 'gh_api_path', 'That endpoint path is not allowed.')
  }
  const lower = p.toLowerCase()
  const prefix = `repos/${repo}`
  if (!(lower === prefix || lower.startsWith(`${prefix}/`) || lower.startsWith(`${prefix}?`))) {
    return refuse(403, 'repo_out_of_scope', `gh api may only call repos/${repo}/… for this card.`)
  }
  let method = 'GET'
  let hasFields = false
  for (let i = 0; i < kept.length; i++) {
    if (isValue[i]) continue
    const tok = kept[i]
    let name = flagName(tok)
    let value: string | undefined
    if (tok.startsWith('--') && tok.includes('=')) value = tok.slice(tok.indexOf('=') + 1)
    else if (/^-[XfF]./.test(tok)) { name = tok.slice(0, 2); value = tok.slice(2) } // -XPOST, -Fk=v
    else if (isValue[i + 1]) value = kept[i + 1]
    if (name === '-X' || name === '--method') method = String(value ?? '').toUpperCase()
    if (name === '-f' || name === '--raw-field') hasFields = true
    if (name === '-F' || name === '--field') {
      hasFields = true
      const v = String(value ?? '')
      const eq = v.indexOf('=')
      if (eq < 0 || v.slice(eq + 1).startsWith('@')) {
        return refuse(403, 'gh_flag_not_allowed', '-F key=@file would read a file on the host; pass the value inline as -F key=value.')
      }
    }
  }
  if (readOnly && (hasFields || !['GET', 'HEAD'].includes(method))) {
    return refuse(403, 'read_only_session', 'This is a read-only (reviewer) session: gh api is GET only.')
  }
  const argv = [...kept]
  argv[positionals[1].i] = p
  return { ok: true, repo, argv }
}

export interface GhRunResult { code: number; stdout: Buffer; stderr: Buffer }
export type GhRunner = (argv: string[], env: Record<string, string>, cwd: string) => Promise<GhRunResult>

const GH_TIMEOUT_MS = () => Number(process.env.CC_BROKER_GH_TIMEOUT_MS) || 10 * 60_000
const GH_MAX_OUTPUT = 16 * 1024 * 1024

const realGhRunner: GhRunner = (argv, env, cwd) =>
  new Promise(resolve => {
    const out: Buffer[] = []
    const err: Buffer[] = []
    let size = 0
    let child
    try {
      child = spawn(process.env.CC_BROKER_GH_BIN || 'gh', argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: GH_TIMEOUT_MS() })
    } catch (e) {
      resolve({ code: 127, stdout: Buffer.alloc(0), stderr: Buffer.from(`gh could not start on the host: ${(e as Error).message}\n`) })
      return
    }
    const take = (bucket: Buffer[]) => (b: Buffer) => {
      size += b.length
      if (size <= GH_MAX_OUTPUT) bucket.push(b)
      else child.kill('SIGKILL')
    }
    child.stdout.on('data', take(out))
    child.stderr.on('data', take(err))
    child.on('error', e => err.push(Buffer.from(`gh could not start on the host: ${e.message}\n`)))
    child.on('close', (code, signal) => {
      if (size > GH_MAX_OUTPUT) err.push(Buffer.from('gh output was too large and was cut off.\n'))
      resolve({ code: code ?? (signal ? 124 : 1), stdout: Buffer.concat(out), stderr: Buffer.concat(err) })
    })
  })

let ghRunner: GhRunner = realGhRunner
/** Tests swap the runner; null restores the real `gh`. */
export function __setGhRunnerForTests(r: GhRunner | null): void {
  ghRunner = r ?? realGhRunner
}

/** Replace every occurrence of the credential with a marker. */
export function scrubCredential(buf: Buffer, credential: string): Buffer {
  if (!credential || buf.indexOf(credential) < 0) return buf
  return Buffer.from(buf.toString('latin1').split(credential).join('[REDACTED]'), 'latin1')
}

/**
 * Run an already-checked gh argv on the host for one repo. The credential is in
 * the child's env only; the child gets an empty temp HOME/cwd, no config, no
 * extensions, no pager and no prompts. Output is scrubbed of the credential.
 */
export async function runGhOnHost(plan: Extract<GhPlan, { ok: true }>, credential: string): Promise<GhRunResult> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-broker-gh-'))
  try {
    const env: Record<string, string> = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: dir,
      GH_CONFIG_DIR: path.join(dir, 'gh'),
      XDG_CONFIG_HOME: dir,
      XDG_CACHE_HOME: path.join(dir, 'cache'),
      XDG_STATE_HOME: path.join(dir, 'state'),
      XDG_DATA_HOME: path.join(dir, 'data'),
      GH_TOKEN: credential,
      GH_REPO: plan.repo,
      GH_HOST: 'github.com',
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
      GH_SPINNER_DISABLED: '1',
      GH_PAGER: 'cat',
      PAGER: 'cat',
      NO_COLOR: '1',
      GIT_TERMINAL_PROMPT: '0',
      LANG: process.env.LANG || 'C.UTF-8',
    }
    const r = await ghRunner(plan.argv, env, dir)
    return { code: r.code, stdout: scrubCredential(r.stdout, credential), stderr: scrubCredential(r.stderr, credential) }
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}
