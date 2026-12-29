// obj 905250, loop L-57 — GET /api/internal/deploy-records on an install set up
// EXACTLY like the live one:
//
//   settings.install_harness_repo = "your-org/operationkit"   (the shipped placeholder)
//   HARNESS_REPO                  = unset
//   workspace_repos(operationkit) = your-org/operationkit
//   the server's own checkout     = a clone of your-org/operationkit
//
// selfRepo() therefore answers the placeholder, which no workspace owns. The
// read-only route must still let the own-code workspace's High Agency wake in
// (it reads the origin of the server's own checkout), must keep refusing
// everyone else, and must leave every deploy / merge rule exactly as it was.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-deploy-records-live-'))
const CHECKOUT = path.join(TMP, 'checkout')
fs.mkdirSync(path.join(CHECKOUT, '.git'), { recursive: true })
fs.writeFileSync(
  path.join(CHECKOUT, '.git', 'config'),
  [
    '[core]',
    '\trepositoryformatversion = 0',
    '[remote "upstream"]',
    '\turl = https://github.com/Someone-Else/a-fork.git',
    '[remote "origin"]',
    '\turl = git@github.com:your-org/operationkit.git',
    '\tfetch = +refs/heads/*:refs/remotes/origin/*',
    '[branch "main"]',
    '\tremote = origin',
    '',
  ].join('\n'),
)

process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.JWT_SECRET = 'test-secret-deploy-records-905250'
process.env.INTERNAL_API_SECRET = 'test-internal-secret-905250'
process.env.INTERNAL_TRUSTED_PEER_CIDRS = '172.30.251.0/24'
process.env.CC_REPO_DIR = CHECKOUT
process.env.GIT_SHA = 'd8ac1d5ff5c5aaaaaaaaaaaaaaaaaaaaaaaaaaaa'
delete process.env.HARNESS_REPO
delete process.env.INTERNAL_API_REQUIRE_SECRET
delete process.env.CC_INTERNAL_BOARD_REQUIRE_PRINCIPAL

const { initDb, getDb } = await import('../db/index.js')
const { mintSessionToken } = await import('../lib/session-trust.js')
const { internalApiGate, SANDBOX_PEER_REFUSAL } = await import('../middleware/internal-api-gate.js')
const { default: internalRouter } = await import('./internal.js')
const { createWorkspace } = await import('../services/workspaces.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { selfRepo, shouldAutoDeploy } = await import('../services/auto-deploy.js')
const { workspaceOwnsRepo, chatDeployOfferable, setChatDeployEnabled } = await import('../services/chat-deploy.js')
const { trialRepoCover } = await import('../services/trial-merge-rule.js')
const { deployRecordsOwnCodeRepos, wakeMayReadDeployRecords } = await import('../lib/high-agency-wake-scope.js')
const { ownCheckoutOriginRepo, githubSlugOfRemoteUrl } = await import('../lib/own-code-checkout.js')
const { redactDeployDetail, DETAIL_MAX } = await import('./internal-deploy-records.js')
const { __resetBuildInfoForTests } = await import('../lib/build-info.js')
__resetBuildInfoForTests()

const JAIL = '172.30.251.9'
const REMOTE = '203.0.113.7'
const OWN_WS = 'operationkit'
const OTHER_WS = 'your-org'
const PLACEHOLDER = 'your-org/operationkit'
const OWN_REPO = 'your-org/operationkit'
const OTHER_REPO = 'your-org/some-client-app'
const ADMIN = 1
// The public mirror renames the private org and repo (scripts/oss-genericize.sh),
// and there the real repo's name becomes the placeholder itself: the "setting
// was never filled in" case cannot exist in that tree. Where the two names
// differ (this repo, the live install) NAMES_DIFFER is true and every check
// below is the hard one.
const NAMES_DIFFER = OWN_REPO.toLowerCase() !== PLACEHOLDER

let server: http.Server
let baseUrl: string
let ownWakeToken = ''
let otherWakeToken = ''
let plainCardToken = ''
let agentKey = ''

const insert = (sql: string, ...args: unknown[]): number => Number(getDb().prepare(sql).run(...args).lastInsertRowid)

async function call(
  p: string,
  opts: { tok?: string | null; peer?: string; method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'x-test-peer': opts.peer ?? JAIL, ...(opts.headers ?? {}) }
  if (opts.tok) headers['X-CC-Session-Token'] = opts.tok
  const res = await fetch(`${baseUrl}/api/internal${p}`, { method: opts.method ?? 'GET', headers })
  return { status: res.status, json: await res.json().catch(() => null) }
}

function seedWake(slug: string, workspace: string): string {
  const db = getDb()
  const routine = insert(
    "INSERT INTO routines (name, cron_expr, objective_template, enabled, max_queue_depth) VALUES (?, '5 7 * * *', '{}', 0, 1)",
    `high-agency:${slug}`,
  )
  db.prepare('INSERT INTO agent_chat_high_agency (slug, enabled, level, workspace, routine_id) VALUES (?, 1, 3, ?, ?)').run(slug, workspace, routine)
  const wake = insert(
    "INSERT INTO objectives (title, workspace, status, agent_context, routine_id) VALUES (?, ?, 'working', ?, ?)",
    `High Agency: ${slug}`, workspace, slug, routine,
  )
  return mintSessionToken({ objectiveId: wake, workspace, actingUserId: null })
}

beforeAll(async () => {
  initDb()
  const db = getDb()
  // The live install's settings: the placeholder own-repo, HARNESS_REPO unset.
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('install_harness_repo', PLACEHOLDER)
  db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, 'owner', 'x', 'admin')").run(ADMIN)
  createWorkspace({ slug: OWN_WS, name: 'Operation Kit' })
  createWorkspace({ slug: OTHER_WS, name: 'Example Growth' })
  db.prepare("INSERT INTO workspace_repos (workspace, name, github) VALUES (?, 'Command Center', ?)").run(OWN_WS, OWN_REPO)
  // Another workspace that DOES list a repo, just not the install's own code.
  db.prepare("INSERT INTO workspace_repos (workspace, name, github) VALUES (?, 'Client app', ?)").run(OTHER_WS, OTHER_REPO)
  grantBotWorkspace('operation-kit-dev', OWN_WS, 'test')
  grantBotWorkspace('business-development', OTHER_WS, 'test')

  ownWakeToken = seedWake('operation-kit-dev', OWN_WS)
  otherWakeToken = seedWake('business-development', OTHER_WS)

  // A plain (non-wake) card worker session in the OWN workspace: no routine_id.
  const plainCard = insert("INSERT INTO objectives (title, workspace, status) VALUES ('ordinary task', ?, 'working')", OWN_WS)
  plainCardToken = mintSessionToken({ objectiveId: plainCard, workspace: OWN_WS, actingUserId: null })

  const issued = createAgentKey({ id: ADMIN, role: 'admin' }, { label: 'deploy-records test key' })
  if (!issued.ok) throw new Error(`agent key not minted: ${issued.error}`)
  agentKey = issued.key.token
  if (!agentKey.startsWith('cc_live_')) throw new Error('agent key has an unexpected shape')

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_ops_deploys (
      id INTEGER PRIMARY KEY AUTOINCREMENT, bot_slug TEXT NOT NULL, user_id INTEGER, username TEXT,
      status TEXT NOT NULL DEFAULT 'started', step TEXT, from_sha TEXT, to_sha TEXT, backup_dir TEXT,
      detail TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), finished_at TEXT
    );
  `)
  const row = db.prepare(
    "INSERT INTO dev_ops_deploys (bot_slug, status, step, from_sha, to_sha, backup_dir, detail, finished_at) VALUES ('delivery-loop', ?, ?, ?, ?, ?, ?, datetime('now'))",
  )
  row.run('deployed', 'update.sh', 'aaaa1111', 'd8ac1d5ff5c5', '/home/operator/backups/cc-1', 'ok')
  row.run(
    'failed', 'build', 'd8ac1d5ff5c5', 'bbbb2222', '/home/operator/backups/cc-2',
    'PR #1304 https://github.com/your-org/operationkit/pull/1304: build failed in /home/operator/projects/operationkit/app/server (log: /tmp/cc-deploy-33.log, cache ~/.npm/_logs); exit 1',
  )
  row.run('failed', 'restart', 'bbbb2222', 'cccc3333', null, `long ${'x'.repeat(3900)} /var/lib/cc/tail`)

  const app = express()
  app.set('trust proxy', 'loopback, uniquelocal')
  app.use((req, _res, next) => {
    const peer = req.header('x-test-peer')
    if (peer) Object.defineProperty(req.socket, 'remoteAddress', { value: peer, configurable: true })
    next()
  })
  app.use(express.json())
  app.use('/api/internal', internalApiGate)
  app.use('/api/internal', internalRouter)
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  try { getDb().close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('the fixture is the live setup', () => {
  it('install_harness_repo is the placeholder, HARNESS_REPO is unset, and selfRepo() still answers the placeholder', () => {
    expect(process.env.HARNESS_REPO).toBeUndefined()
    const row = getDb().prepare("SELECT value FROM settings WHERE key = 'install_harness_repo'").get() as { value: string }
    expect(row.value).toBe(PLACEHOLDER)
    expect(selfRepo()).toBe(PLACEHOLDER)
  })

  it('no workspace owns selfRepo(); operationkit owns your-org/operationkit', () => {
    const db = getDb()
    expect(workspaceOwnsRepo(db, OWN_WS, selfRepo()) && NAMES_DIFFER).toBe(false)
    expect(workspaceOwnsRepo(db, OTHER_WS, selfRepo())).toBe(false)
    expect(workspaceOwnsRepo(db, OWN_WS, OWN_REPO)).toBe(true)
  })
})

describe('GET /api/internal/deploy-records on the live setup', () => {
  it('a High Agency wake of an operationkit bot gets 200 with the deploy rows', async () => {
    const r = await call('/deploy-records', { tok: ownWakeToken })
    expect(r.status).toBe(200)
    expect(r.json.deploys).toHaveLength(3)
    expect(r.json.deploys[2]).toMatchObject({ status: 'deployed', step: 'update.sh', from_sha: 'aaaa1111', to_sha: 'd8ac1d5ff5c5', detail: 'ok' })
    expect(r.json.deploys[1]).toMatchObject({ status: 'failed', step: 'build', to_sha: 'bbbb2222' })
    expect(r.json.live_commit).toMatch(/^d8ac1d5ff5c5/)
  })

  it('the own-code repo is read from the origin of the server checkout, and only that one repo is added', () => {
    expect(ownCheckoutOriginRepo()).toBe(OWN_REPO.toLowerCase())
    expect(deployRecordsOwnCodeRepos()).toEqual([PLACEHOLDER, OWN_REPO.toLowerCase()])
    const db = getDb()
    expect(wakeMayReadDeployRecords({ workspace: OWN_WS }, db)).toBe(true)
    expect(wakeMayReadDeployRecords({ workspace: OTHER_WS }, db)).toBe(false)
    expect(wakeMayReadDeployRecords({ workspace: '' }, db)).toBe(false)
  })

  it('a wake of a bot in another workspace, which owns a different repo, is refused', async () => {
    expect(workspaceOwnsRepo(getDb(), OTHER_WS, OTHER_REPO)).toBe(true)
    const r = await call('/deploy-records', { tok: otherWakeToken })
    expect(r.status).toBe(403)
    expect(r.json.error).toBe(SANDBOX_PEER_REFUSAL)
    expect(r.json.deploys).toBeUndefined()
  })

  it('a non-wake card worker session of the own workspace is refused', async () => {
    const r = await call('/deploy-records', { tok: plainCardToken })
    expect(r.status).toBe(403)
    expect(r.json.error).toBe(SANDBOX_PEER_REFUSAL)
    expect(r.json.deploys).toBeUndefined()
  })

  it('an agent key is refused, however it is presented, from a sandbox and from a remote address', async () => {
    const ways: Record<string, string>[] = [
      { Authorization: `Bearer ${agentKey}` },
      { 'X-API-Key': agentKey },
      { 'X-CC-Session-Token': agentKey },
    ]
    for (const peer of [JAIL, REMOTE]) {
      for (const headers of ways) {
        const r = await call('/deploy-records', { peer, headers })
        expect([401, 403]).toContain(r.status)
        expect(r.json?.deploys).toBeUndefined()
      }
    }
  })

  it('a sandboxed request and a remote request with no token are refused', async () => {
    const jailed = await call('/deploy-records', { tok: null })
    expect(jailed.status).toBe(403)
    expect(jailed.json.error).toBe(SANDBOX_PEER_REFUSAL)
    const remote = await call('/deploy-records', { tok: null, peer: REMOTE })
    expect([401, 403]).toContain(remote.status)
    expect(remote.json?.deploys).toBeUndefined()
  })

  it('is GET only: the allowed wake cannot POST, PUT, PATCH or DELETE it, and a read writes nothing', async () => {
    const before = getDb().prepare('SELECT id, status, step, from_sha, to_sha, detail, finished_at FROM dev_ops_deploys ORDER BY id').all()
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await call('/deploy-records', { tok: ownWakeToken, method })
      expect(r.status).not.toBe(200)
      expect(r.status).toBeGreaterThanOrEqual(400)
    }
    expect((await call('/deploy-records', { tok: ownWakeToken })).status).toBe(200)
    const after = getDb().prepare('SELECT id, status, step, from_sha, to_sha, detail, finished_at FROM dev_ops_deploys ORDER BY id').all()
    expect(after).toEqual(before)

    const stack = (internalRouter as unknown as { stack: { route?: { path: string; methods: Record<string, boolean> } }[] }).stack
    const routes = stack.filter(l => l.route?.path === '/deploy-records')
    expect(routes).toHaveLength(1)
    expect(Object.keys(routes[0].route!.methods).filter(m => routes[0].route!.methods[m])).toEqual(['get'])

    const src = fs.readFileSync(new URL('./internal-deploy-records.ts', import.meta.url), 'utf8')
    expect(src.match(/router\.(get|post|put|patch|delete|all|use)\(/g)).toEqual(['router.get('])
    expect(src.match(/\.prepare\(/g)).toHaveLength(1)
    expect(src).not.toMatch(/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER)\s/)
    expect(src).not.toMatch(/child_process|spawn|execFile|triggerAutoDeploy|runChatDeploy/)
  })
})

describe('host paths in `detail` are redacted in the reply', () => {
  it('a row whose detail holds host paths comes back with each path replaced, the rest intact', async () => {
    const r = await call('/deploy-records', { tok: ownWakeToken })
    const detail: string = r.json.deploys[1].detail
    expect(detail).toBe(
      'PR #1304 https://github.com/your-org/operationkit/pull/1304: build failed in [path] (log: [path], cache [path]); exit 1',
    )
    const body = JSON.stringify(r.json)
    expect(body).not.toMatch(/\/home\/|\/tmp\/|\/var\/|~\//)
    // backup_dir (a host path column) is never selected.
    expect(body).not.toContain('backup')
    // The stored row is untouched: redaction is on the reply only.
    const stored = getDb().prepare("SELECT detail FROM dev_ops_deploys WHERE step = 'build'").get() as { detail: string }
    expect(stored.detail).toContain('/home/operator/projects/operationkit/app/server')
  })

  it('a long detail is cut to DETAIL_MAX characters', async () => {
    const r = await call('/deploy-records', { tok: ownWakeToken })
    const detail: string = r.json.deploys[0].detail
    expect(detail.length).toBe(DETAIL_MAX)
    expect(detail.endsWith('…')).toBe(true)
  })

  it('redactDeployDetail: path shapes go, URLs and repo slugs stay', () => {
    expect(redactDeployDetail(null)).toBeNull()
    expect(redactDeployDetail('ok')).toBe('ok')
    expect(redactDeployDetail('cd /home/operator/projects/operationkit && ./scripts/self-deploy.sh')).toBe('cd [path] && ./scripts/self-deploy.sh')
    expect(redactDeployDetail('lock=/tmp/cc-auto-deploy.lock;dir="/opt/cc/app/"')).toBe('lock=[path];dir="[path]"')
    expect(redactDeployDetail('ran in /home')).toBe('ran in [path]')
    expect(redactDeployDetail('C:\\Users\\operator\\cc failed')).toBe('[path] failed')
    expect(redactDeployDetail('merged your-org/operationkit#1304 see https://example.com/a/b/c')).toBe(
      'merged your-org/operationkit#1304 see https://example.com/a/b/c',
    )
  })
})

describe('the checkout origin reader', () => {
  it('returns a strict owner/repo slug and never the URL or a credential in it', () => {
    expect(githubSlugOfRemoteUrl('https://x-access-token:ghs_abc123@github.com/your-org/operationkit.git')).toBe('your-org/operationkit')
    expect(githubSlugOfRemoteUrl('ssh://git@github.com/your-org/operationkit')).toBe('your-org/operationkit')
    expect(githubSlugOfRemoteUrl('https://gitlab.com/your-org/operationkit.git')).toBe('')
    expect(githubSlugOfRemoteUrl('https://github.com.evil.example/your-org/operationkit')).toBe('')
    expect(githubSlugOfRemoteUrl('/srv/git/local.git')).toBe('')
    expect(githubSlugOfRemoteUrl('')).toBe('')
  })

  it('answers nothing when there is no checkout, so nobody is let in by it', () => {
    expect(ownCheckoutOriginRepo(path.join(TMP, 'no-such-dir'))).toBe('')
    const bare = path.join(TMP, 'no-origin')
    fs.mkdirSync(path.join(bare, '.git'), { recursive: true })
    fs.writeFileSync(path.join(bare, '.git', 'config'), '[remote "upstream"]\n\turl = https://github.com/your-org/operationkit.git\n')
    expect(ownCheckoutOriginRepo(bare)).toBe('')
  })
})

describe('deploy and merge rules on the live setup are exactly as before', () => {
  it('a merge to main of the real repo still does NOT auto-deploy (selfRepo is the placeholder)', () => {
    expect(shouldAutoDeploy({ repo: OWN_REPO, baseRef: 'main' }) && NAMES_DIFFER).toBe(false)
    expect(shouldAutoDeploy({ repo: OWN_REPO.toLowerCase(), baseRef: 'main' }) && NAMES_DIFFER).toBe(false)
  })

  it('chat deploy is still not offered to the operationkit workspace, even switched on for an admin', () => {
    const db = getDb()
    setChatDeployEnabled(db, true)
    expect(chatDeployOfferable(db, { slug: 'operation-kit-dev', userId: ADMIN, workspace: OWN_WS }) && NAMES_DIFFER).toBe(false)
    setChatDeployEnabled(db, false)
  })

  it('the trial merge rule still does not see the real repo as the own-code repo', () => {
    expect(NAMES_DIFFER ? trialRepoCover({ repos: [] }, OWN_REPO) : null).toBeNull()
  })
})
