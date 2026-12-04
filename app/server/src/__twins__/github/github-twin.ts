/**
 * GitHub digital twin (obj 902048) — a STATEFUL fake of the slice of the GitHub
 * API that Operation Kit uses, for headless end-to-end tests.
 *
 * What makes it a twin and not a mock:
 *  - It mirrors the real REST routes (`/repos/{o}/{r}/pulls`, `…/pulls/{n}/files`,
 *    `…/commits/{sha}/check-runs`, …) and answers in GitHub's JSON shapes.
 *  - It starts from seeded state (`seed()` / `POST /_twin/seed`).
 *  - It REMEMBERS writes: a PR opened through the API is listed, read back and
 *    merged by later calls; a check run posted for a sha shows up in that sha's
 *    check-runs list.
 *  - It talks back: every state change queues a signed webhook delivery
 *    (`x-hub-signature-256`, the same HMAC the app verifies) to the subscribed
 *    URLs. Deliveries are sent only when the test calls `drainWebhooks()`, so
 *    the order of events is decided by the test, never by a timer.
 *
 * Deterministic by construction: PR numbers, shas, delivery ids and timestamps
 * come from counters and a fixed clock, never from Math.random or Date.now.
 *
 * Test-only code. Nothing in the production server imports this module.
 * Design and rollout: docs/testing/digital-twins.md.
 */
import http from 'node:http'
import crypto from 'node:crypto'

export interface TwinPull {
  number: number
  title: string
  body: string
  state: 'open' | 'closed'
  merged: boolean
  merged_at: string | null
  merge_commit_sha: string | null
  draft: boolean
  head: { ref: string; sha: string }
  base: { ref: string }
  user: { login: string }
  files: string[]
  created_at: string
  updated_at: string
}

export interface TwinCheckRun {
  id: number
  name: string
  head_sha: string
  status: 'queued' | 'in_progress' | 'completed'
  conclusion: string | null
}

export interface TwinRepo {
  full_name: string
  default_branch: string
  /** branch name → head sha */
  branches: Record<string, string>
  /** branch name → files changed on it relative to the default branch */
  branchFiles: Record<string, string[]>
  pulls: TwinPull[]
  checkRuns: TwinCheckRun[]
  /** commit sha → commit statuses, newest last (`POST /repos/{r}/statuses/{sha}`) */
  statuses: Record<string, TwinStatus[]>
}

export interface TwinStatus {
  state: 'error' | 'failure' | 'pending' | 'success'
  context: string
  description: string
}

export interface TwinWebhook {
  url: string
  secret: string
  /** GitHub event names; empty = all */
  events: string[]
}

export interface TwinDelivery {
  id: string
  event: string
  url: string
  payload: unknown
  status: number | null
  response: string | null
}

export interface TwinRequest {
  method: string
  path: string
  status: number
}

export interface GithubTwinSeed {
  repos?: Array<{ full_name: string; default_branch?: string; branches?: Record<string, string> }>
  webhooks?: TwinWebhook[]
  /** login the API acts as (`GET /user`) */
  login?: string
}

const FIXED_EPOCH_MS = Date.UTC(2026, 0, 1, 0, 0, 0)

export class GithubTwin {
  private server: http.Server | null = null
  private repos = new Map<string, TwinRepo>()
  private webhooks: TwinWebhook[] = []
  private pending: Array<Omit<TwinDelivery, 'status' | 'response'>> = []
  readonly deliveries: TwinDelivery[] = []
  readonly requests: TwinRequest[] = []
  /** Calls the twin does not implement. A test should assert this stays empty. */
  readonly unhandled: string[] = []
  private login = 'twin-bot'
  private tick = 0
  private seq = 0
  baseUrl = ''

  // ── lifecycle ────────────────────────────────────────────────────────────

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res)
    })
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve))
    const addr = this.server.address()
    if (!addr || typeof addr === 'string') throw new Error('github-twin: no address')
    this.baseUrl = `http://127.0.0.1:${addr.port}`
    return this.baseUrl
  }

  async stop(): Promise<void> {
    if (!this.server) return
    await new Promise<void>((resolve) => this.server!.close(() => resolve()))
    this.server = null
  }

  reset(): void {
    this.repos.clear()
    this.webhooks = []
    this.pending = []
    this.deliveries.length = 0
    this.requests.length = 0
    this.unhandled.length = 0
    this.login = 'twin-bot'
    this.tick = 0
    this.seq = 0
  }

  seed(seed: GithubTwinSeed): void {
    if (seed.login) this.login = seed.login
    for (const r of seed.repos ?? []) {
      const def = r.default_branch ?? 'main'
      this.repos.set(r.full_name, {
        full_name: r.full_name,
        default_branch: def,
        branches: { [def]: this.sha(`${r.full_name}:${def}`), ...(r.branches ?? {}) },
        branchFiles: {},
        pulls: [],
        checkRuns: [],
        statuses: {},
      })
    }
    for (const w of seed.webhooks ?? []) this.webhooks.push({ ...w, events: w.events ?? [] })
  }

  state(): { repos: TwinRepo[]; webhooks: Array<Omit<TwinWebhook, 'secret'>>; pending: number } {
    return {
      repos: [...this.repos.values()].map((r) => structuredClone(r)),
      webhooks: this.webhooks.map(({ url, events }) => ({ url, events })),
      pending: this.pending.length,
    }
  }

  // ── direct (in-process) operations, also reachable over HTTP ───────────────

  /** What `git push` does to GitHub's state: a branch now points at a new sha
   *  carrying these changed files. (A git smart-HTTP twin is a follow-up card.) */
  push(repoName: string, branch: string, files: string[]): string {
    const repo = this.repo(repoName)
    const sha = this.sha(`${repoName}:${branch}:${files.join(',')}`)
    repo.branches[branch] = sha
    repo.branchFiles[branch] = [...files]
    for (const pr of repo.pulls) {
      if (pr.state === 'open' && pr.head.ref === branch) {
        pr.head.sha = sha
        pr.files = [...files]
        pr.updated_at = this.now()
        this.emit('pull_request', repo, { action: 'synchronize', number: pr.number, pull_request: this.pullJson(repo, pr) })
      }
    }
    return sha
  }

  /** Send every queued webhook delivery, in order, and wait for each answer. */
  async drainWebhooks(): Promise<TwinDelivery[]> {
    const sent: TwinDelivery[] = []
    while (this.pending.length) {
      const d = this.pending.shift()!
      const hook = this.webhooks.find((w) => w.url === d.url)
      const body = JSON.stringify(d.payload)
      const sig = 'sha256=' + crypto.createHmac('sha256', hook?.secret ?? '').update(body).digest('hex')
      let status: number | null = null
      let response: string | null = null
      try {
        const res = await fetch(d.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-github-event': d.event,
            'x-github-delivery': d.id,
            'x-hub-signature-256': sig,
            'user-agent': 'GitHub-Hookshot/twin',
          },
          body,
        })
        status = res.status
        response = await res.text()
      } catch (e) {
        response = `delivery failed: ${(e as Error).message}`
      }
      const done = { ...d, status, response }
      this.deliveries.push(done)
      sent.push(done)
    }
    return sent
  }

  // ── internals ──────────────────────────────────────────────────────────

  private now(): string {
    this.tick += 1
    return new Date(FIXED_EPOCH_MS + this.tick * 1000).toISOString().replace('.000Z', 'Z')
  }

  private sha(seed: string): string {
    this.seq += 1
    return crypto.createHash('sha1').update(`${seed}#${this.seq}`).digest('hex')
  }

  private repo(name: string): TwinRepo {
    const r = this.repos.get(name)
    if (!r) throw new TwinHttpError(404, 'Not Found')
    return r
  }

  private emit(event: string, repo: TwinRepo, payload: Record<string, unknown>): void {
    const full = { ...payload, repository: this.repoJson(repo), sender: { login: this.login } }
    for (const hook of this.webhooks) {
      if (hook.events.length && !hook.events.includes(event)) continue
      this.seq += 1
      this.pending.push({ id: `twin-delivery-${this.seq}`, event, url: hook.url, payload: full })
    }
  }

  private repoJson(repo: TwinRepo) {
    const [owner, name] = repo.full_name.split('/')
    return { full_name: repo.full_name, name, owner: { login: owner }, default_branch: repo.default_branch, private: true }
  }

  pullJson(repo: TwinRepo, pr: TwinPull) {
    return {
      number: pr.number,
      title: pr.title,
      body: pr.body,
      state: pr.state,
      merged: pr.merged,
      merged_at: pr.merged_at,
      merge_commit_sha: pr.merge_commit_sha,
      draft: pr.draft,
      // Same URL shape as real GitHub: the app parses repo + number out of it.
      html_url: `https://github.com/${repo.full_name}/pull/${pr.number}`,
      url: `${this.baseUrl}/repos/${repo.full_name}/pulls/${pr.number}`,
      head: { ref: pr.head.ref, sha: pr.head.sha },
      base: { ref: pr.base.ref },
      user: pr.user,
      mergeable_state: pr.state === 'open' ? 'clean' : 'unknown',
      created_at: pr.created_at,
      updated_at: pr.updated_at,
    }
  }

  private findPull(repo: TwinRepo, n: number): TwinPull {
    const pr = repo.pulls.find((p) => p.number === n)
    if (!pr) throw new TwinHttpError(404, 'Not Found')
    return pr
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://twin')
    const method = (req.method ?? 'GET').toUpperCase()
    let status = 200
    let out: unknown
    try {
      const raw = await readBody(req)
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      const r = this.route(method, url, body)
      status = r.status
      out = r.body
    } catch (e) {
      if (e instanceof TwinHttpError) {
        status = e.status
        out = { message: e.message, documentation_url: 'https://docs.github.com/rest' }
        if (e.unhandled) this.unhandled.push(`${method} ${url.pathname}`)
      } else {
        status = 500
        out = { message: (e as Error).message }
      }
    }
    this.requests.push({ method, path: url.pathname + url.search, status })
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(out === undefined ? '' : JSON.stringify(out))
  }

  /** The route table. Exported shape: `{status, body}`. */
  route(method: string, url: URL, body: Record<string, unknown>): { status: number; body: unknown } {
    const p = url.pathname.replace(/\/+$/, '')
    let m: RegExpMatchArray | null

    // ── control API (not GitHub) ──
    if (p === '/_twin/reset' && method === 'POST') { this.reset(); return { status: 200, body: { ok: true } } }
    if (p === '/_twin/seed' && method === 'POST') { this.seed(body as GithubTwinSeed); return { status: 200, body: { ok: true } } }
    if (p === '/_twin/state' && method === 'GET') return { status: 200, body: this.state() }
    if (p === '/_twin/push' && method === 'POST') {
      const sha = this.push(String(body.repo), String(body.branch), (body.files as string[]) ?? [])
      return { status: 200, body: { sha } }
    }
    if (p === '/_twin/requests' && method === 'GET') return { status: 200, body: { requests: this.requests, unhandled: this.unhandled } }

    // ── GitHub REST ──
    if (p === '/user' && method === 'GET') return { status: 200, body: { login: this.login, id: 1 } }

    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)$/)) && method === 'GET') {
      return { status: 200, body: this.repoJson(this.repo(m[1])) }
    }

    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls$/))) {
      const repo = this.repo(m[1])
      if (method === 'GET') {
        const state = url.searchParams.get('state') ?? 'open'
        const head = url.searchParams.get('head') // "owner:branch" on real GitHub
        const branch = head?.includes(':') ? head.split(':')[1] : head
        const list = repo.pulls
          .filter((pr) => state === 'all' || pr.state === state)
          .filter((pr) => !branch || pr.head.ref === branch)
          .sort((a, b) => b.number - a.number)
        return { status: 200, body: list.map((pr) => this.pullJson(repo, pr)) }
      }
      if (method === 'POST') {
        const head = String(body.head ?? '')
        const base = String(body.base ?? repo.default_branch)
        const branch = head.includes(':') ? head.split(':')[1] : head
        if (!repo.branches[branch]) {
          throw new TwinHttpError(422, `Validation Failed: head ${head} does not exist (push the branch first)`)
        }
        if (repo.pulls.some((pr) => pr.state === 'open' && pr.head.ref === branch)) {
          throw new TwinHttpError(422, `Validation Failed: A pull request already exists for ${branch}.`)
        }
        const created = this.now()
        const pr: TwinPull = {
          number: repo.pulls.length + 1,
          title: String(body.title ?? ''),
          body: String(body.body ?? ''),
          state: 'open',
          merged: false,
          merged_at: null,
          merge_commit_sha: null,
          draft: body.draft === true,
          head: { ref: branch, sha: repo.branches[branch] },
          base: { ref: base },
          user: { login: this.login },
          files: [...(repo.branchFiles[branch] ?? [])],
          created_at: created,
          updated_at: created,
        }
        repo.pulls.push(pr)
        this.emit('pull_request', repo, { action: 'opened', number: pr.number, pull_request: this.pullJson(repo, pr) })
        return { status: 201, body: this.pullJson(repo, pr) }
      }
    }

    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/))) {
      const repo = this.repo(m[1])
      const pr = this.findPull(repo, Number(m[2]))
      if (method === 'GET') return { status: 200, body: this.pullJson(repo, pr) }
      if (method === 'PATCH') {
        if (typeof body.title === 'string') pr.title = body.title
        if (typeof body.body === 'string') pr.body = body.body
        if (body.state === 'closed' && pr.state === 'open') {
          pr.state = 'closed'
          pr.updated_at = this.now()
          this.emit('pull_request', repo, { action: 'closed', number: pr.number, pull_request: this.pullJson(repo, pr) })
        }
        return { status: 200, body: this.pullJson(repo, pr) }
      }
    }

    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/files$/)) && method === 'GET') {
      const pr = this.findPull(this.repo(m[1]), Number(m[2]))
      return { status: 200, body: pr.files.map((filename) => ({ filename, status: 'modified' })) }
    }

    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge$/)) && method === 'PUT') {
      const repo = this.repo(m[1])
      const pr = this.findPull(repo, Number(m[2]))
      if (pr.state !== 'open') throw new TwinHttpError(405, 'Pull Request is not mergeable')
      if (body.sha && body.sha !== pr.head.sha) throw new TwinHttpError(409, 'Head branch was modified. Review and try the merge again.')
      pr.state = 'closed'
      pr.merged = true
      pr.merged_at = this.now()
      pr.updated_at = pr.merged_at
      pr.merge_commit_sha = this.sha(`${repo.full_name}:merge:${pr.number}`)
      repo.branches[repo.default_branch] = pr.merge_commit_sha
      this.emit('pull_request', repo, { action: 'closed', number: pr.number, pull_request: this.pullJson(repo, pr) })
      return { status: 200, body: { sha: pr.merge_commit_sha, merged: true, message: 'Pull Request successfully merged' } }
    }

    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/check-runs$/)) && method === 'POST') {
      const repo = this.repo(m[1])
      this.seq += 1
      const run: TwinCheckRun = {
        id: this.seq,
        name: String(body.name ?? 'check'),
        head_sha: String(body.head_sha ?? ''),
        status: (body.status as TwinCheckRun['status']) ?? 'queued',
        conclusion: (body.conclusion as string | undefined) ?? null,
      }
      repo.checkRuns.push(run)
      this.emit('check_run', repo, { action: run.status === 'completed' ? 'completed' : 'created', check_run: run })
      return { status: 201, body: run }
    }

    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/commits\/([^/]+)\/check-runs$/)) && method === 'GET') {
      const repo = this.repo(m[1])
      const sha = repo.branches[m[2]] ?? m[2]
      const runs = repo.checkRuns.filter((c) => c.head_sha === sha)
      return { status: 200, body: { total_count: runs.length, check_runs: runs } }
    }

    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/statuses\/([0-9a-f]{40})$/)) && method === 'POST') {
      const repo = this.repo(m[1])
      const st: TwinStatus = {
        state: String(body.state ?? 'pending') as TwinStatus['state'],
        context: String(body.context ?? 'default'),
        description: String(body.description ?? ''),
      }
      if (!['error', 'failure', 'pending', 'success'].includes(st.state)) throw new TwinHttpError(422, 'Validation Failed: state')
      ;(repo.statuses[m[2]] ??= []).push(st)
      this.emit('status', repo, { sha: m[2], ...st })
      return { status: 201, body: { ...st, sha: m[2] } }
    }

    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/commits\/([^/]+)\/statuses$/)) && method === 'GET') {
      const repo = this.repo(m[1])
      const sha = repo.branches[m[2]] ?? m[2]
      return { status: 200, body: [...(repo.statuses[sha] ?? [])].reverse() }
    }

    if ((m = p.match(/^\/repos\/([^/]+\/[^/]+)\/commits\/([^/]+)\/status$/)) && method === 'GET') {
      const repo = this.repo(m[1])
      const sha = repo.branches[m[2]] ?? m[2]
      // Combined status: the latest status per context, plus check runs.
      const latest = new Map<string, TwinStatus>()
      for (const st of repo.statuses[sha] ?? []) latest.set(st.context, st)
      const states = [
        ...[...latest.values()].map((st) => st.state),
        ...repo.checkRuns.filter((c) => c.head_sha === sha).map((c) =>
          c.status !== 'completed' ? 'pending' : c.conclusion === 'success' || c.conclusion === 'skipped' ? 'success' : 'failure'),
      ]
      const state = states.length === 0 ? 'pending'
        : states.some((x) => x === 'failure' || x === 'error') ? 'failure'
          : states.every((x) => x === 'success') ? 'success' : 'pending'
      return { status: 200, body: { state, sha, total_count: latest.size, statuses: [...latest.values()] } }
    }

    throw new TwinHttpError(404, 'Not Found', true)
  }
}

export class TwinHttpError extends Error {
  constructor(public status: number, message: string, public unhandled = false) {
    super(message)
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}
