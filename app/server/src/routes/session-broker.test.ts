/**
 * /api/session-broker (obj 901743, public issue #136): card sessions reach
 * GitHub, Google Workspace and workspace MCP servers through the host, with
 * their card-scoped CC_SESSION_TOKEN, and every request is scoped:
 *   - only the card's own token, only while the card is live and unchanged;
 *   - GitHub only for repos linked to the card's workspace, and only when the
 *     owner's connector rules allow this card (agent key, delegated card);
 *   - Google only within the card's connector mode (drafts_only refuses reads
 *     BEFORE any Google request), never returning the refresh token;
 *   - workspace MCP only for the card's own workspace, token added on the host.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'

const TMP_DB = path.join(os.tmpdir(), `cc-session-broker-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-session-broker-xxxxxx'
process.env.SECRETS_MASTER_KEY = Buffer.alloc(32, 6).toString('base64')
process.env.TEST_CRED_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64')
process.env.GOOGLE_OAUTH_CLIENT_ID = 'broker-test-client.apps.googleusercontent.com'
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'GOCSPX-broker-test-client-secret'
process.env.CC_SESSION_BROKER_RATE_PER_MIN = '10000'

const { initDb, getDb } = await import('../db/index.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const githubTokens = await import('../services/user-github-tokens.js')
const google = await import('../services/user-google-connections.js')
const { setSecret } = await import('../services/secrets-store.js')
const { setAccess } = await import('../connectors/access.js')
const { mcpSecretKey, __setMcpFetchForTests } = await import('../services/workspace-mcp-servers.js')
const { __setGithubFetchForTests, __setGhRunnerForTests } = await import('../services/github-broker-relay.js')
const { default: router } = await import('./session-broker.js')
const { ensureConnectorBrokerShims, connectorBrokerSessionEnv } = await import('../services/connector-broker-shims.js')
const { execFile, spawnSync } = await import('child_process')
const hasGit = spawnSync('git', ['--version']).status === 0 && spawnSync('curl', ['--version']).status === 0

const OWNER = 11
const OTHER = 12
const PAT = 'github_pat_11BROKER_ownerSecret_0000000000'
const OTHER_PAT = 'github_pat_11BROKER_otherSecret_1111111111'
const REFRESH = '1//broker-owner-refresh-token-zzzzzzzz'
const ACCESS = 'ya29.broker-owner-access-token'
const MCP_TOKEN = 'mcp-server-secret-token-abcdef'

let server: http.Server
let baseUrl: string

interface GoogleCall { url: string; auth: string | null; method: string }
let googleCalls: GoogleCall[] = []
interface McpCall { url: string; headers: Record<string, string>; body: string | undefined; method: string }
let mcpCalls: McpCall[] = []
interface UpstreamCall { url: string; auth: string | null; body: string; contentType: string | null }
let upstream: UpstreamCall[] = []
let upstreamStatus = 200
/** When set, the FIRST upstream request answers 302 to this Location (obj 902147). */
let upstreamRedirect: string | null = null
interface GhRun { argv: string[]; env: Record<string, string>; cwd: string }
let ghRuns: GhRun[] = []
let ghExit = 0
const INFO_REFS = '/api/session-broker/github/git/acme/app.git/info/refs?service=git-upload-pack'

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
async function gitGet(p: string, authorization: string) {
  return fetch(`${baseUrl}${p}`, { headers: { authorization } })
}
async function gh(args: string[], token: string, ctx: { repo?: string; branch?: string }) {
  const form = new URLSearchParams()
  for (const a of args) form.append('a', a)
  if (ctx.repo) form.set('repo', ctx.repo)
  if (ctx.branch) form.set('branch', ctx.branch)
  const res = await fetch(`${baseUrl}/api/session-broker/github/gh`, {
    method: 'POST',
    headers: { 'X-CC-Session-Token': token, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  })
  return { status: res.status, text: await res.text(), exit: res.headers.get('x-cc-gh-exit'), stderrBytes: res.headers.get('x-cc-gh-stderr-bytes') }
}

function seedUser(id: number, username: string): void {
  getDb().prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', 'admin')`).run(id, username)
}

function addCard(id: number, over: Record<string, unknown> = {}): void {
  const row = { id, title: `card ${id}`, status: 'working', workspace: 'ws-a', project: 'app', created_by: OWNER, agent_context: 'general', ...over }
  const cols = Object.keys(row)
  getDb().prepare(`INSERT INTO objectives (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(c => (row as Record<string, unknown>)[c]))
}

function tokenFor(objectiveId: number, workspace = 'ws-a', actingUserId: number | null = OWNER): string {
  return mintSessionToken({ objectiveId, workspace, actingUserId })
}

async function get(p: string, token?: string) {
  const res = await fetch(`${baseUrl}${p}`, { headers: token ? { 'X-CC-Session-Token': token } : {} })
  return { status: res.status, text: await res.text() }
}

async function rpc(p: string, token: string, body: unknown) {
  const res = await fetch(`${baseUrl}${p}`, {
    method: 'POST',
    headers: { 'X-CC-Session-Token': token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, text, json: text ? JSON.parse(text) : null }
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const app = express()
  app.use(express.json())
  app.use('/api/session-broker', router)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`

  google.__setFetchForTests(async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    googleCalls.push({ url, auth: headers.get('authorization'), method: init?.method ?? 'GET' })
    if (url.includes('/messages?')) return new Response(JSON.stringify({ messages: [{ id: 'm1' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    if (url.includes('/messages/m1')) {
      return new Response(JSON.stringify({ id: 'm1', snippet: 'hi', payload: { headers: [{ name: 'From', value: 'a@b.c' }, { name: 'Subject', value: 'Hello' }] } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/drafts')) return new Response(JSON.stringify({ id: 'd1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  })
  __setGithubFetchForTests(async (url, init) => {
    const body = init.body ? Buffer.from(await new Response(init.body as BodyInit).arrayBuffer()).toString('utf8') : ''
    const h = new Headers(init.headers)
    upstream.push({ url, auth: h.get('authorization'), body, contentType: h.get('content-type') })
    if (upstreamRedirect && upstream.length === 1) return new Response(null, { status: 302, headers: { location: upstreamRedirect } })
    if (upstreamStatus !== 200) return new Response('nope', { status: upstreamStatus, headers: { 'www-authenticate': 'Basic realm="GitHub"' } })
    const pkt = (x: string) => (Buffer.byteLength(x) + 4).toString(16).padStart(4, '0') + x
    return new Response(pkt('# service=git-upload-pack\n') + '0000' + pkt(`${'a'.repeat(40)} refs/heads/main\n`) + '0000', {
      status: 200,
      headers: { 'content-type': 'application/x-git-upload-pack-advertisement', 'set-cookie': 'x=1' },
    })
  })
  __setGhRunnerForTests(async (argv, env, cwd) => {
    ghRuns.push({ argv, env, cwd })
    return { code: ghExit, stdout: Buffer.from(`ran ${argv.join(' ')} with ${env.GH_TOKEN}\n`), stderr: Buffer.from('stderr-line\n') }
  })
  __setMcpFetchForTests(async (url: string, init?: RequestInit) => {
    mcpCalls.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body as string | undefined, method: init?.method ?? 'GET' })
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }), { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' } })
  })
})

afterAll(async () => {
  __setGithubFetchForTests(null)
  __setGhRunnerForTests(null)
  google.__setFetchForTests(null)
  __setMcpFetchForTests(null)
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { fs.unlinkSync(TMP_DB) } catch { /* gone */ }
})

beforeEach(() => {
  const db = getDb()
  db.exec(`DELETE FROM objectives; DELETE FROM user_github_tokens; DELETE FROM agent_api_keys; DELETE FROM users;
           DELETE FROM workspace_repos; DELETE FROM workspace_mcp_servers; DELETE FROM secrets;`)
  try { db.exec('DELETE FROM connector_access') } catch { /* lazy table */ }
  try { db.exec('DELETE FROM user_google_connections') } catch { /* lazy table */ }
  googleCalls = []
  mcpCalls = []
  upstream = []
  upstreamStatus = 200
  upstreamRedirect = null
  ghRuns = []
  ghExit = 0
  seedUser(OWNER, 'owner')
  seedUser(OTHER, 'other')
  for (const ws of ['ws-a', 'ws-b']) db.prepare(`INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)`).run(ws, ws)
  db.prepare(`INSERT INTO workspace_repos (workspace, name, github) VALUES ('ws-a', 'app', 'Acme/App')`).run()
  db.prepare(`INSERT INTO workspace_repos (workspace, name, github) VALUES ('ws-b', 'other', 'acme/other-secret-repo')`).run()
  githubTokens.upsert(OWNER, { rawToken: PAT, login: 'owner-gh', githubUserId: 1, email: '1+owner-gh@users.noreply.github.com', scopes: null, tokenType: 'pat_fine' })
  githubTokens.upsert(OTHER, { rawToken: OTHER_PAT, login: 'other-gh', githubUserId: 2, email: '2+other-gh@users.noreply.github.com', scopes: null, tokenType: 'pat_fine' })
  google.upsert(OWNER, {
    googleEmail: 'owner@example.com',
    googleSub: 'sub-owner',
    refreshToken: REFRESH,
    accessToken: ACCESS,
    accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    scopes: google.GOOGLE_SCOPES.join(' '),
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID as string,
  })
})

describe('auth: only the card\'s own live token', () => {
  it('no token / a forged token is a 401 (git gets a Basic challenge, never a credential)', async () => {
    addCard(1)
    const none = await fetch(`${baseUrl}${INFO_REFS}`)
    expect(none.status).toBe(401)
    expect(none.headers.get('www-authenticate')).toMatch(/^Basic /)
    expect((await get(INFO_REFS, 'ccs_forged.payload')).status).toBe(401)
    expect((await gitGet(INFO_REFS, basic('cc-session', 'ccs_forged.payload'))).status).toBe(401)
    expect((await gitGet(INFO_REFS, basic('x-access-token', tokenFor(1)))).status).toBe(401) // only the cc-session user
    expect(upstream).toHaveLength(0)
  })
  it('a request that came through a proxy (forwarding headers) is refused even with a valid token', async () => {
    addCard(4)
    const res = await fetch(`${baseUrl}${INFO_REFS}`, {
      headers: { 'X-CC-Session-Token': tokenFor(4), 'X-Forwarded-For': '203.0.113.9' },
    })
    expect(res.status).toBe(403)
    const text = await res.text()
    expect(text).toContain('not_on_box')
    expect(text).not.toContain(PAT)
    expect(upstream).toHaveLength(0)
  })
  it('an ended card\'s token stops working', async () => {
    addCard(2, { status: 'done' })
    const r = await get(INFO_REFS, tokenFor(2))
    expect(r.status).toBe(403)
    expect(r.text).toContain('card_ended')
    expect(upstream).toHaveLength(0)
  })
  it('a card reassigned since the token was minted is refused (never another person\'s connection)', async () => {
    addCard(3, { assigned_user_id: OTHER })
    const r = await get(INFO_REFS, tokenFor(3, 'ws-a', OWNER))
    expect(r.status).toBe(403)
    expect(r.text).toContain('owner_changed')
    expect(upstream).toHaveLength(0)
  })
})

describe('GitHub: the owner\'s token is never returned to a session (obj 901943)', () => {
  it('the two routes that used to return the raw token are retired (410), even for a fully allowed card', async () => {
    addCard(10)
    for (const p of [
      '/api/session-broker/github/token?repo=acme/app',
      '/api/session-broker/github/git-credential?protocol=https&host=github.com&path=Acme/App.git',
    ]) {
      const r = await get(p, tokenFor(10))
      expect(r.status, p).toBe(410)
      expect(r.text).toContain('github_token_not_issued')
      expect(r.text).not.toContain(PAT)
    }
  })
  it('git fetch is relayed for a linked repo: the credential is added on the host and is in no response', async () => {
    addCard(20)
    const res = await gitGet(INFO_REFS, basic('cc-session', tokenFor(20)))
    const body = await res.text()
    expect(res.status).toBe(200)
    expect(body).toContain('refs/heads/main')
    expect(res.headers.get('content-type')).toBe('application/x-git-upload-pack-advertisement')
    expect(upstream).toHaveLength(1)
    expect(upstream[0].url).toBe('https://github.com/acme/app.git/info/refs?service=git-upload-pack')
    expect(upstream[0].auth).toBe(`Basic ${Buffer.from(`x-access-token:${PAT}`).toString('base64')}`)
    const everything = body + JSON.stringify([...res.headers.entries()])
    expect(everything).not.toContain(PAT)
    expect(everything).not.toContain(Buffer.from(`x-access-token:${PAT}`).toString('base64'))
  })
  it('git push is relayed with the request body streamed to github.com', async () => {
    addCard(21)
    const res = await fetch(`${baseUrl}/api/session-broker/github/git/Acme/App.git/git-receive-pack`, {
      method: 'POST',
      headers: { authorization: basic('cc-session', tokenFor(21)), 'content-type': 'application/x-git-receive-pack-request' },
      body: 'PACK-bytes-from-the-session',
    })
    expect(res.status).toBe(200)
    expect(await res.text()).not.toContain(PAT)
    expect(upstream[0].url).toBe('https://github.com/acme/app.git/git-receive-pack')
    expect(upstream[0].body).toBe('PACK-bytes-from-the-session')
    expect(upstream[0].contentType).toBe('application/x-git-receive-pack-request')
  })
  it('a read-only (reviewer) session can fetch but not push', async () => {
    addCard(22)
    const ro = mintSessionToken({ objectiveId: 22, workspace: 'ws-a', actingUserId: OWNER, readOnly: true })
    expect((await gitGet(INFO_REFS, basic('cc-session', ro))).status).toBe(200)
    const push = await gitGet('/api/session-broker/github/git/acme/app.git/info/refs?service=git-receive-pack', basic('cc-session', ro))
    expect(push.status).toBe(403)
    expect(await push.text()).toContain('read_only_session')
    expect(upstream).toHaveLength(1)
  })
  it('only the smart-HTTP endpoints are relayed (no LFS, no dumb HTTP, no other path)', async () => {
    addCard(23)
    for (const p of [
      '/api/session-broker/github/git/acme/app.git/info/lfs/objects/batch',
      '/api/session-broker/github/git/acme/app.git/info/refs',
      '/api/session-broker/github/git/acme/app.git/HEAD',
      '/api/session-broker/github/git/acme/app.git/../../other/repo.git/info/refs?service=git-upload-pack',
    ]) {
      const r = await gitGet(p, basic('cc-session', tokenFor(23)))
      expect(r.status, p).toBeGreaterThanOrEqual(400)
    }
    expect(upstream).toHaveLength(0)
  })
  it('refusals never reflect request HTML as a renderable page (CodeQL js/reflected-xss)', async () => {
    addCard(24)
    const hostile = '<script>alert(1)</script>'
    const git = await gitGet(`/api/session-broker/github/git/acme/app.git/info/refs?service=${encodeURIComponent(hostile)}`, basic('cc-session', tokenFor(24)))
    expect(git.status).toBe(403)
    expect(git.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(git.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await git.text()).not.toContain('<script')
    const put = await fetch(`${baseUrl}/api/session-broker/github/git/acme/app.git/git-receive-pack`, { method: 'PUT', headers: { authorization: basic('cc-session', tokenFor(24)) } })
    expect(await put.text()).toBe('git_method: git-receive-pack is POST only.\n')
    const form = new URLSearchParams()
    form.append('a', hostile)
    form.set('repo', 'acme/app')
    const res = await fetch(`${baseUrl}/api/session-broker/github/gh`, {
      method: 'POST',
      headers: { 'X-CC-Session-Token': tokenFor(24), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    })
    expect(res.status).toBe(403)
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(upstream).toHaveLength(0)
    expect(ghRuns).toHaveLength(0)
  })

  it('a repo linked only to ANOTHER workspace (or nowhere) is refused, and github.com is never called', async () => {
    addCard(12)
    for (const repo of ['acme/other-secret-repo', 'someone/random']) {
      const r = await get(`/api/session-broker/github/git/${repo}.git/info/refs?service=git-upload-pack`, tokenFor(12))
      expect(r.status, repo).toBe(403)
      expect(r.text).toContain('repo_out_of_scope')
    }
    addCard(18, { project: 'other' })
    expect((await get('/api/session-broker/github/git/acme/other-secret-repo.git/info/refs?service=git-upload-pack', tokenFor(18))).status).toBe(403)
    expect(upstream).toHaveLength(0)
  })
  it('GitHub rejecting the credential becomes a 403 with no challenge (git does not retry with the session token)', async () => {
    addCard(24)
    upstreamStatus = 401
    const r = await gitGet(INFO_REFS, basic('cc-session', tokenFor(24)))
    expect(r.status).toBe(403)
    expect(r.headers.get('www-authenticate')).toBeNull()
    expect(await r.text()).toContain('github_credential_rejected')
  })
  it('a card filed by an agent key without GitHub on its list is refused (rule re-checked per request)', async () => {
    const keyId = Number(getDb()
      .prepare(`INSERT INTO agent_api_keys (user_id, label, key_hash, last4, scopes, connectors) VALUES (?, 'cos-bot', 'h1', 'abcd', '[]', '[]')`)
      .run(OWNER).lastInsertRowid)
    addCard(15, { agent_key_id: keyId })
    const r = await get(INFO_REFS, tokenFor(15))
    expect(r.status).toBe(403)
    expect(r.text).toContain('github_key_connector')
    const g = await gh(['pr', 'list'], tokenFor(15), { repo: 'acme/app' })
    expect(g.status).toBe(403)
    expect(g.text).toContain('github_key_connector')
    expect(upstream).toHaveLength(0)
    expect(ghRuns).toHaveLength(0)
  })
  it('a delegated card gets the assignee\'s GitHub only after the assignee opts in', async () => {
    addCard(16, { created_by: OTHER, assigned_user_id: OWNER })
    expect((await get(INFO_REFS, tokenFor(16))).status).toBe(403)
    setAccess('github', OWNER, { agents: null, workspaces: null, allow_delegated: true })
    expect((await get(INFO_REFS, tokenFor(16))).status).toBe(200)
    expect(upstream.at(-1)?.auth).toBe(`Basic ${Buffer.from(`x-access-token:${PAT}`).toString('base64')}`)
  })
  it('a Settings → Secrets GH_TOKEN override still wins, used on the host only', async () => {
    setSecret({ scope: { scopeType: 'workspace', workspace: 'ws-a' }, key: 'GH_TOKEN', value: 'ghp_storeOverrideToken000000000' })
    addCard(17)
    const r = await get(INFO_REFS, tokenFor(17))
    expect(r.status).toBe(200)
    expect(r.text).not.toContain('ghp_storeOverrideToken000000000')
    expect(upstream.at(-1)?.auth).toBe(`Basic ${Buffer.from('x-access-token:ghp_storeOverrideToken000000000').toString('base64')}`)
  })
})

describe.skipIf(!hasGit)('end to end: real git through the session shims and this router', () => {
  it('git ls-remote on github.com reaches GitHub only via the relay, and nothing git sees holds the token', async () => {
    addCard(40)
    const bin = ensureConnectorBrokerShims(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-e2e-bin-')))
    const base: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'cc-e2e-home-')),
      GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ASKPASS: '/bin/false',
      GIT_TRACE_CURL: '1', GIT_TRACE_REDACT: '0', CC_GITHUB_BROKER: '1', CC_SESSION_TOKEN: tokenFor(40),
    }
    const env = { ...base, ...connectorBrokerSessionEnv(base, bin, `${baseUrl}/api/session-broker`) }
    const r = await new Promise<{ code: number; out: string }>(resolve => {
      execFile('git', ['ls-remote', 'https://github.com/Acme/App.git'], { env, encoding: 'utf8', timeout: 30_000 }, (err, stdout, stderr) => {
        resolve({ code: err ? 1 : 0, out: stdout + stderr })
      })
    })
    expect(r.code).toBe(0)
    expect(r.out).toContain('refs/heads/main')
    expect(r.out).not.toContain(PAT)
    expect(r.out).not.toContain(Buffer.from(`x-access-token:${PAT}`).toString('base64'))
    expect(upstream.map(u => u.url)).toEqual(['https://github.com/acme/app.git/info/refs?service=git-upload-pack'])
    expect(upstream[0].auth).toBe(`Basic ${Buffer.from(`x-access-token:${PAT}`).toString('base64')}`)
  })
})

describe('gh runs on the host; only its output comes back (obj 901943)', () => {
  it('an allowed command runs with the credential in the CHILD env only, pinned to the repo, and output is scrubbed', async () => {
    addCard(30)
    const r = await gh(['pr', 'view', '--json', 'title'], tokenFor(30), { repo: 'https://github.com/Acme/App.git', branch: 'feat/x' })
    expect(r.status).toBe(200)
    expect(r.exit).toBe('0')
    expect(ghRuns).toHaveLength(1)
    expect(ghRuns[0].argv).toEqual(['pr', 'view', 'feat/x', '--json', 'title'])
    expect(ghRuns[0].env.GH_TOKEN).toBe(PAT)
    expect(ghRuns[0].env.GH_REPO).toBe('acme/app')
    expect(ghRuns[0].env.GH_PROMPT_DISABLED).toBe('1')
    expect(ghRuns[0].env.HOME).toBe(ghRuns[0].cwd)
    expect(Object.keys(ghRuns[0].env).sort()).not.toContain('CC_SESSION_TOKEN')
    // The fake gh echoes its env: the credential is scrubbed from what the session sees.
    expect(r.text).toContain('[REDACTED]')
    expect(r.text).not.toContain(PAT)
    expect(r.text).toContain('stderr-line')
    expect(Number(r.stderrBytes)).toBe(Buffer.byteLength('stderr-line\n'))
  })
  it('pr create gets --head <session branch> when none is given; the exit code is passed back', async () => {
    addCard(31)
    ghExit = 1
    const r = await gh(['pr', 'create', '--title', 'T', '--body', 'see https://github.com/other/repo'], tokenFor(31), { repo: 'acme/app', branch: 'feat/y' })
    expect(r.status).toBe(200)
    expect(r.exit).toBe('1')
    expect(ghRuns[0].argv).toEqual(['pr', 'create', '--title', 'T', '--body', 'see https://github.com/other/repo', '--head', 'feat/y'])
  })
  it('refuses, before anything runs: gh auth / extension / graphql / other repos / host files / other hosts', async () => {
    addCard(32)
    const cases: [string[], string][] = [
      [['auth', 'token'], 'gh_command_not_allowed'],
      [['auth', 'status', '--show-token'], 'gh_command_not_allowed'],
      [['extension', 'install', 'x/y'], 'gh_command_not_allowed'],
      [['alias', 'set', 'x', '!sh'], 'gh_command_not_allowed'],
      [['repo', 'clone', 'acme/app'], 'gh_command_not_allowed'],
      [['secret', 'list'], 'gh_command_not_allowed'],
      [['api', 'graphql', '-f', 'query={viewer{login}}'], 'gh_api_graphql'],
      [['api', 'user'], 'repo_out_of_scope'],
      [['api', 'repos/acme/other-secret-repo/contents/x'], 'repo_out_of_scope'],
      [['api', 'repos/acme/app/../../../user'], 'gh_api_path'],
      [['api', 'https://api.github.com/user'], 'repo_out_of_scope'],
      [['api', 'https://api.github.com/repos/acme/app/issues'], 'repo_out_of_scope'],
      [['api', 'repos/acme/app/issues', '-F', 'body=@/etc/passwd'], 'gh_flag_not_allowed'],
      [['api', 'repos/acme/app/issues', '--input', '/etc/passwd'], 'gh_flag_not_allowed'],
      [['pr', 'view', '-R', 'acme/other-secret-repo'], 'repo_out_of_scope'],
      [['pr', 'view', 'https://github.com/acme/other-secret-repo/pull/1'], 'repo_out_of_scope'],
      [['pr', 'list', '--hostname', 'evil.example'], 'gh_flag_not_allowed'],
      [['pr', 'create', '--body-file', '/etc/passwd'], 'gh_flag_not_allowed'],
      [['pr', 'view', '--web'], 'gh_flag_not_allowed'],
      [['pr', 'merge', '12', '--admin'], 'gh_flag_not_allowed'],
      [['pr', 'view', '-c', 'https://github.com/acme/other-secret-repo/pull/1'], 'repo_out_of_scope'],
      [['pr', 'create', '-F', '/etc/passwd'], 'gh_flag_not_allowed'],
    ]
    for (const [args, code] of cases) {
      const r = await gh(args, tokenFor(32), { repo: 'acme/app' })
      expect(r.status, args.join(' ')).toBeGreaterThanOrEqual(400)
      expect(r.text, args.join(' ')).toContain(code)
      expect(r.text).not.toContain(PAT)
    }
    expect(ghRuns).toHaveLength(0)
  })
  it('a read-only (reviewer) session gets the read subcommands only', async () => {
    addCard(33)
    const ro = mintSessionToken({ objectiveId: 33, workspace: 'ws-a', actingUserId: OWNER, readOnly: true })
    expect((await gh(['pr', 'view', '12'], ro, { repo: 'acme/app' })).status).toBe(200)
    expect((await gh(['api', 'repos/acme/app/pulls/12/comments'], ro, { repo: 'acme/app' })).status).toBe(200)
    for (const args of [['pr', 'create', '--title', 'x', '--body', 'y'], ['pr', 'merge', '12'], ['api', '-X', 'POST', 'repos/acme/app/issues'], ['api', 'repos/acme/app/issues', '-f', 'title=x']]) {
      const r = await gh(args, ro, { repo: 'acme/app' })
      expect(r.status, args.join(' ')).toBe(403)
      expect(r.text).toContain('read_only_session')
    }
    expect(ghRuns).toHaveLength(2)
  })
  it('no repo at all is a 400, and a repo outside the workspace is refused without running gh', async () => {
    addCard(34)
    expect((await gh(['pr', 'list'], tokenFor(34), {})).status).toBe(400)
    const r = await gh(['pr', 'list'], tokenFor(34), { repo: 'acme/other-secret-repo' })
    expect(r.status).toBe(403)
    expect(r.text).toContain('repo_out_of_scope')
    expect(ghRuns).toHaveLength(0)
  })
})

describe('Google Workspace: host-side MCP, connector mode enforced before Google is called', () => {
  it('initialize + tools/list for an ordinary card (read_and_drafts)', async () => {
    addCard(20)
    const init = await rpc('/api/session-broker/google/mcp', tokenFor(20), { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    expect(init.json.result.protocolVersion).toBe('2025-06-18')
    expect(init.json.result.instructions).toContain('read_and_drafts')
    const list = await rpc('/api/session-broker/google/mcp', tokenFor(20), { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(list.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(['calendar_list_events', 'gmail_create_draft', 'gmail_list_inbox', 'gmail_read_message'])
  })
  it('reads the inbox with a host-refreshed access token; the refresh token and client secret never reach the session', async () => {
    addCard(21)
    const r = await rpc('/api/session-broker/google/mcp', tokenFor(21), { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gmail_list_inbox', arguments: { limit: 5 } } })
    expect(r.status).toBe(200)
    expect(r.json.result.isError).toBeUndefined()
    expect(r.json.result.content[0].text).toContain('Hello')
    expect(googleCalls.length).toBeGreaterThan(0)
    expect(googleCalls.every(c => c.auth === `Bearer ${ACCESS}`)).toBe(true)
    for (const secret of [REFRESH, ACCESS, process.env.GOOGLE_OAUTH_CLIENT_SECRET as string]) expect(r.text).not.toContain(secret)
  })
  it('drafts_only (a scoped bot): reads are not listed and are refused with NO Google request; drafts still work', async () => {
    setAccess('google-workspace', OWNER, { agents: ['example-general-counsel'], workspaces: null, allow_delegated: false })
    addCard(22, { agent_context: 'example-general-counsel' })
    const list = await rpc('/api/session-broker/google/mcp', tokenFor(22), { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(list.json.result.tools.map((t: { name: string }) => t.name)).toEqual(['gmail_create_draft'])
    const read = await rpc('/api/session-broker/google/mcp', tokenFor(22), { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gmail_list_inbox', arguments: {} } })
    expect(read.json.result.isError).toBe(true)
    expect(read.json.result.content[0].text).toContain('drafts_only')
    expect(googleCalls).toEqual([])
    const draft = await rpc('/api/session-broker/google/mcp', tokenFor(22), { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gmail_create_draft', arguments: { to: 'x@y.z', subject: 's', body: 'b' } } })
    expect(draft.json.result.isError).toBeUndefined()
    expect(draft.json.result.content[0].text).toContain('Nothing was sent')
    expect(googleCalls.some(c => c.url.endsWith('/drafts') && c.method === 'POST')).toBe(true)
  })
  it('a card the owner\'s Who can use it rule leaves out gets no tools and no Google request', async () => {
    setAccess('google-workspace', OWNER, { agents: ['someone-else'], workspaces: null, allow_delegated: false })
    addCard(23)
    const list = await rpc('/api/session-broker/google/mcp', tokenFor(23), { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(list.json.result.tools).toEqual([])
    const call = await rpc('/api/session-broker/google/mcp', tokenFor(23), { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gmail_create_draft', arguments: { to: 'x@y.z', subject: 's', body: 'b' } } })
    expect(call.json.result.isError).toBe(true)
    expect(googleCalls).toEqual([])
  })
  it('a read-only (reviewer) session token gets no Google tools, so no drafts either', async () => {
    addCard(25)
    const ro = mintSessionToken({ objectiveId: 25, workspace: 'ws-a', actingUserId: OWNER, readOnly: true })
    const list = await rpc('/api/session-broker/google/mcp', ro, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(list.json.result.tools).toEqual([])
    const call = await rpc('/api/session-broker/google/mcp', ro, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'gmail_create_draft', arguments: { to: 'x@y.z', subject: 's', body: 'b' } } })
    expect(call.json.result.isError).toBe(true)
    expect(googleCalls).toEqual([])
  })
  it('a JSON-RPC batch is capped (one request cannot fan out into hundreds of Google calls)', async () => {
    addCard(26)
    const batch = Array.from({ length: 21 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'gmail_list_inbox', arguments: {} } }))
    const r = await rpc('/api/session-broker/google/mcp', tokenFor(26), batch)
    expect(r.status).toBe(400)
    expect(googleCalls).toEqual([])
  })
  it('there is no send tool', async () => {
    addCard(24)
    const r = await rpc('/api/session-broker/google/mcp', tokenFor(24), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gmail_send', arguments: {} } })
    expect(r.json.result.isError).toBe(true)
    expect(googleCalls).toEqual([])
  })
})

describe('workspace MCP relay: the server token is added on the host, own workspace only', () => {
  function addServer(workspace: string, slug: string): number {
    const id = Number(getDb()
      .prepare(`INSERT INTO workspace_mcp_servers (workspace, slug, name, url, transport, auth_type, status, enabled) VALUES (?, ?, ?, ?, 'streamable_http', 'api_key', 'connected', 1)`)
      .run(workspace, slug, slug, `https://mcp.example.com/${slug}`).lastInsertRowid)
    setSecret({ scope: { scopeType: 'workspace', workspace }, key: mcpSecretKey(id, 'ACCESS_TOKEN'), value: MCP_TOKEN, serviceOnly: true, source: 'server' })
    return id
  }
  it('relays to the card\'s workspace server with its credential', async () => {
    addServer('ws-a', 'crm')
    addCard(30)
    const r = await rpc('/api/session-broker/mcp/crm', tokenFor(30), { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(r.status).toBe(200)
    expect(mcpCalls).toHaveLength(1)
    expect(mcpCalls[0].url).toBe('https://mcp.example.com/crm')
    expect(mcpCalls[0].headers.authorization).toBe(`Bearer ${MCP_TOKEN}`)
    expect(mcpCalls[0].headers['x-cc-session-token']).toBeUndefined()
    expect(r.text).not.toContain(MCP_TOKEN)
  })
  it('another workspace\'s server is a 404 and is never called', async () => {
    addServer('ws-b', 'secret-crm')
    addCard(31)
    const r = await rpc('/api/session-broker/mcp/secret-crm', tokenFor(31), { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(r.status).toBe(404)
    expect(mcpCalls).toEqual([])
  })
})

describe('git relay: outbound host allowlist (obj 902147, CodeQL js/request-forgery)', () => {
  it('follows a redirect that stays on github.com and re-sends the credential there', async () => {
    addCard(40)
    upstreamRedirect = 'https://github.com/acme/app-renamed.git/info/refs?service=git-upload-pack'
    const res = await gitGet(INFO_REFS, basic('cc-session', tokenFor(40)))
    expect(res.status).toBe(200)
    expect(upstream.map(u => u.url)).toEqual([
      'https://github.com/acme/app.git/info/refs?service=git-upload-pack',
      'https://github.com/acme/app-renamed.git/info/refs?service=git-upload-pack',
    ])
    expect(upstream[1].auth).toBe(upstream[0].auth)
  })
  it('refuses a redirect off the allowlist: the other host is never requested and no credential leaves', async () => {
    addCard(41)
    for (const loc of [
      'https://evil.example/steal',
      'https://github.com.evil.example/acme/app.git/info/refs',
      'https://x-access-token:t@evil.example/',
      'https://github.com@evil.example/',
      'https://169.254.169.254/latest/meta-data/',
      'http://github.com/acme/app.git/info/refs',
      '//evil.example/acme/app.git/info/refs',
    ]) {
      upstream = []
      upstreamRedirect = loc
      const res = await gitGet(INFO_REFS, basic('cc-session', tokenFor(41)))
      const text = await res.text()
      expect(res.status, loc).toBe(502)
      expect(text, loc).toContain('github_host_not_allowed')
      expect(text).not.toContain(PAT)
      expect(upstream.map(u => u.url), loc).toEqual(['https://github.com/acme/app.git/info/refs?service=git-upload-pack'])
    }
  })
})
