/**
 * obj 901743 (issue #136), obj 901943: the session-side git credential helper
 * and gh wrapper. They are static (no secret) and NEVER receive a GitHub
 * credential: git goes through the broker's relay authenticated with the
 * session's own CC_SESSION_TOKEN, and gh runs on the host. Exercised for real
 * here (git, sh, curl) against a fake broker.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFile, execFileSync, spawnSync } from 'child_process'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import {
  GH_ADMIN_MERGE_REFUSAL,
  GH_SHIM_SCRIPT,
  GIT_BROKER_USER,
  GIT_HELPER_SCRIPT,
  GITHUB_HELPER_CONFIG_KEY,
  connectorBrokerSessionEnv,
  ensureConnectorBrokerShims,
  ghGuardSessionEnv,
} from './connector-broker-shims.js'

const SESSION_TOKEN = 'ccs_fake.sessiontoken'
const SHA = '0123456789abcdef0123456789abcdef01234567'

let server: http.Server
let brokerUrl: string
interface Seen { method: string; path: string; token: string | undefined; auth: string | undefined; body: string }
const seen: Seen[] = []

/** A temp dir scripts can be executed from (some sandboxes mount /tmp noexec). */
function execDir(prefix: string): string {
  for (const base of [os.tmpdir(), os.homedir()]) {
    const d = fs.mkdtempSync(path.join(base, prefix))
    const probe = path.join(d, 'probe')
    fs.writeFileSync(probe, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    if (spawnSync(probe).status === 0) { fs.rmSync(probe); return d }
    fs.rmSync(d, { recursive: true, force: true })
  }
  throw new Error('no executable temp dir')
}

const pkt = (s: string) => (Buffer.byteLength(s) + 4).toString(16).padStart(4, '0') + s

const has = (bin: string) => { try { execFileSync(bin, ['--version'], { stdio: 'pipe' }); return true } catch { return false } }
const toolsAvailable = has('git') && has('curl')

const basicOf = (auth: string | undefined) => {
  const m = /^Basic (.+)$/.exec(auth ?? '')
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : null
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const u = new URL(req.url ?? '/', 'http://x')
      const body = Buffer.concat(chunks).toString('utf8')
      seen.push({ method: req.method ?? '', path: `${u.pathname}${u.search}`, token: req.headers['x-cc-session-token'] as string | undefined, auth: req.headers.authorization, body })
      // git relay: Basic challenge first, then the session's own token.
      if (u.pathname.includes('/github/git/')) {
        if (basicOf(req.headers.authorization) !== `${GIT_BROKER_USER}:${SESSION_TOKEN}`) {
          res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="broker"' }).end('session_token_invalid')
          return
        }
        if (!/\/github\/git\/acme\/app(\.git)?\/info\/refs$/.test(u.pathname)) { res.writeHead(403).end('repo_out_of_scope'); return }
        res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' })
        res.end(pkt('# service=git-upload-pack\n') + '0000' + pkt(`${SHA} HEAD\0multi_ack symref=HEAD:refs/heads/main\n`) + pkt(`${SHA} refs/heads/main\n`) + '0000')
        return
      }
      if (req.headers['x-cc-session-token'] !== SESSION_TOKEN) { res.writeHead(401).end('session_token_invalid'); return }
      if (u.pathname.endsWith('/github/gh')) {
        const form = new URLSearchParams(body)
        const args = form.getAll('a')
        if (args[0] === 'auth') { res.writeHead(403).end('gh_command_not_allowed: gh auth is not available through the broker.\n'); return }
        const err = Buffer.from('warning from gh\n')
        const out = Buffer.from(JSON.stringify({ args, repo: form.get('repo'), branch: form.get('branch') }) + '\n')
        res.writeHead(200, { 'X-CC-Gh-Exit': args.includes('--fail') ? '3' : '0', 'X-CC-Gh-Stderr-Bytes': String(err.length) })
        res.end(Buffer.concat([err, out]))
        return
      }
      res.writeHead(404).end()
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const a = server.address()
  if (!a || typeof a === 'string') throw new Error('no address')
  brokerUrl = `http://127.0.0.1:${a.port}/api/session-broker`
})
afterAll(async () => { await new Promise<void>(r => server.close(() => r())) })

describe('the scripts and the env that wires them', () => {
  it('contain no credential and never fetch one; the env values contain no `$`', () => {
    for (const s of [GIT_HELPER_SCRIPT, GH_SHIM_SCRIPT]) {
      expect(s).not.toMatch(/gh[pousr]_[A-Za-z0-9]{10,}|github_pat_/)
      expect(s).not.toContain('/github/token')
      expect(s).not.toContain('/github/git-credential')
      expect(s).not.toContain('GH_TOKEN=')
    }
    expect(GH_SHIM_SCRIPT).toContain('X-CC-Session-Token: $CC_SESSION_TOKEN')
    const env = connectorBrokerSessionEnv({ CC_GITHUB_BROKER: '1', PATH: '/usr/bin' }, '/home/jailuser/.cc/cc-broker-bin', 'http://localhost:3002/api/session-broker')
    for (const v of Object.values(env)) expect(v).not.toContain('$')
    expect(env.PATH).toBe('/home/jailuser/.cc/cc-broker-bin:/usr/bin')
    expect(env.GIT_CONFIG_COUNT).toBe('6')
    const pairs = Array.from({ length: 6 }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]])
    expect(pairs).toEqual([
      [GITHUB_HELPER_CONFIG_KEY, ''],
      ['url.http://localhost:3002/api/session-broker/github/git/.insteadOf', 'https://github.com/'],
      ['url.http://localhost:3002/api/session-broker/github/git/.insteadOf', 'git@github.com:'],
      ['url.http://localhost:3002/api/session-broker/github/git/.insteadOf', 'ssh://git@github.com/'],
      ['credential.http://localhost:3002.helper', ''],
      ['credential.http://localhost:3002.helper', '!sh /home/jailuser/.cc/cc-broker-bin/git-credential-cc'],
    ])
    expect(env.CC_CONNECTOR_BROKER_URL).toBe('http://localhost:3002/api/session-broker')
    expect(Object.keys(env).some(k => /TOKEN/.test(k))).toBe(false)
  })
  it('adds nothing when the session\'s GitHub is not brokered, and appends after existing GIT_CONFIG entries', () => {
    expect(connectorBrokerSessionEnv({}, '/x')).toEqual({})
    const env = connectorBrokerSessionEnv({ CC_GITHUB_BROKER: '1', GIT_CONFIG_COUNT: '2' }, '/x')
    expect(env.GIT_CONFIG_COUNT).toBe('8')
    expect(env.GIT_CONFIG_KEY_2).toBe(GITHUB_HELPER_CONFIG_KEY)
  })
})

describe.skipIf(!toolsAvailable)('real git + sh + curl against a fake broker', () => {
  let bin: string
  let home: string
  beforeAll(() => {
    bin = ensureConnectorBrokerShims(execDir('cc-broker-bin-'))
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-broker-home-'))
    expect(fs.statSync(path.join(bin, 'git-credential-cc')).mode & 0o777).toBe(0o755)
  })
  function sessionEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const base: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ASKPASS: '/bin/false',
      CC_GITHUB_BROKER: '1',
      CC_SESSION_TOKEN: SESSION_TOKEN,
      ...extra,
    }
    return { ...base, ...connectorBrokerSessionEnv(base, bin, brokerUrl) }
  }
  // Async on purpose: the fake broker lives in THIS process, so a sync child
  // would block the event loop that has to answer it.
  function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, input = '', cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise(resolve => {
      const child = execFile(cmd, args, { env, cwd, encoding: 'utf8', timeout: 30_000 }, (err, stdout, stderr) => {
        resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr })
      })
      // A refused gh exits before reading stdin; that EPIPE is expected, not a failure.
      child.stdin?.on('error', () => {})
      child.stdin?.end(input)
    })
  }

  it('git ls-remote on a github.com URL goes through the relay, authenticated with the SESSION token only', async () => {
    seen.length = 0
    const env = sessionEnv()
    expect(env.GH_TOKEN).toBeUndefined()
    const r = await run('git', ['ls-remote', 'https://github.com/acme/app.git'], env)
    expect(r.stderr).toBe('')
    expect(r.stdout).toContain(`${SHA}\trefs/heads/main`)
    const relayed = seen.filter(s => s.path.includes('/github/git/acme/app.git/info/refs'))
    expect(relayed.length).toBeGreaterThanOrEqual(2) // the unauthenticated try, then the Basic one
    expect(basicOf(relayed.at(-1)?.auth)).toBe(`${GIT_BROKER_USER}:${SESSION_TOKEN}`)
  })
  it('an ssh-style GitHub remote is relayed the same way', async () => {
    const r = await run('git', ['ls-remote', 'git@github.com:acme/app.git'], sessionEnv())
    expect(r.stdout).toContain('refs/heads/main')
  })
  it('a repo the broker refuses fails the git command (no other login is tried)', async () => {
    const r = await run('git', ['ls-remote', 'https://github.com/evil/repo.git'], sessionEnv())
    expect(r.code).not.toBe(0)
    expect(r.stdout).toBe('')
  })
  it('the helper answers nothing for github.com or another host, so no session token leaves the box', async () => {
    for (const host of ['github.com', 'evil.example', '127.0.0.1:1']) {
      const r = await run('sh', [path.join(bin, 'git-credential-cc'), 'get'], sessionEnv(), `protocol=https\nhost=${host}\n\n`)
      expect(r.stdout, host).toBe('')
    }
    const origin = new URL(brokerUrl)
    const ok = await run('sh', [path.join(bin, 'git-credential-cc'), 'get'], sessionEnv(), `protocol=http\nhost=${origin.host}\n\n`)
    expect(ok.stdout).toBe(`username=${GIT_BROKER_USER}\npassword=${SESSION_TOKEN}\n`)
  })
  it('the gh wrapper sends argv, repo and branch to the broker and replays stdout, stderr and the exit code', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gh-repo-'))
    execFileSync('git', ['init', '-q', '-b', 'feat/x', repoDir])
    execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/Acme/App.git'])
    const env = sessionEnv()
    const r = await run(path.join(bin, 'gh'), ['pr', 'view', '--json', 'title,body'], env, '', repoDir)
    expect(r.code).toBe(0)
    expect(r.stderr).toBe('warning from gh\n')
    const echoed = JSON.parse(r.stdout)
    // The raw config URL, not the insteadOf-rewritten broker URL.
    expect(echoed).toEqual({ args: ['pr', 'view', '--json', 'title,body'], repo: 'https://github.com/Acme/App.git', branch: 'feat/x' })
    const failed = await run(path.join(bin, 'gh'), ['run', 'view', '--fail'], env, '', repoDir)
    expect(failed.code).toBe(3)
  })
  it('--body-file and -F (pr/issue) are inlined from the session\'s file; -F on gh api is left alone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gh-body-'))
    const f = path.join(dir, 'body.md')
    fs.writeFileSync(f, 'line one & two\nsee https://github.com/other/repo')
    const env = sessionEnv({ GH_REPO: 'acme/app' })
    const a = JSON.parse((await run(path.join(bin, 'gh'), ['pr', 'create', '--title', 'T', '--body-file', f], env, '', dir)).stdout)
    expect(a.args).toEqual(['pr', 'create', '--title', 'T', '--body', 'line one & two\nsee https://github.com/other/repo'])
    const b = JSON.parse((await run(path.join(bin, 'gh'), ['issue', 'comment', '7', '-F', f], env, '', dir)).stdout)
    expect(b.args).toEqual(['issue', 'comment', '7', '--body', 'line one & two\nsee https://github.com/other/repo'])
    const c = JSON.parse((await run(path.join(bin, 'gh'), ['api', 'repos/acme/app/issues', '-F', 'n=1'], env, '', dir)).stdout)
    expect(c.args).toEqual(['api', 'repos/acme/app/issues', '-F', 'n=1'])
    const d = JSON.parse((await run(path.join(bin, 'gh'), ['pr', 'comment', '--body-file', '-'], env, 'from stdin', dir)).stdout)
    expect(d.args).toEqual(['pr', 'comment', '--body', 'from stdin'])
  })
  it('a broker refusal is printed and exits 1; CC_GH_BROKER=0 runs the local gh with no credential', async () => {
    const refused = await run(path.join(bin, 'gh'), ['auth', 'token'], sessionEnv({ GH_REPO: 'acme/app' }))
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('gh_command_not_allowed')
    const fakeDir = execDir('cc-fake-gh-')
    fs.writeFileSync(path.join(fakeDir, 'gh'), '#!/bin/sh\necho "GH_TOKEN=${GH_TOKEN:-none} ARGS=$*"\n', { mode: 0o755 })
    const env = sessionEnv({ PATH: `${fakeDir}:${process.env.PATH}` })
    const optOut = (await run(path.join(bin, 'gh'), ['pr', 'view', '--repo=acme/app'], { ...env, PATH: `${bin}:${fakeDir}:${process.env.PATH}`, CC_GH_BROKER: '0' })).stdout
    expect(optOut.trim()).toBe('GH_TOKEN=none ARGS=pr view --repo=acme/app')
  })

  // obj 901971: agents ran `gh pr merge --admin` with the owner's PAT and merged
  // past the main ruleset while behind / red. The wrapper refuses it before
  // anything reaches the broker (which runs gh with the owner's PAT on the host)
  // or a local gh; the fake real gh records whether it was ever started.
  describe('admin-merge guard (obj 901971)', () => {
    let fakeDir: string
    let ran: string
    beforeAll(() => {
      fakeDir = execDir('cc-fake-gh-admin-')
      ran = path.join(fakeDir, 'ran.log')
      fs.writeFileSync(path.join(fakeDir, 'gh'), `#!/bin/sh\necho "$*" >> "${ran}"\necho "GH_TOKEN=\${GH_TOKEN:-none} ARGS=$*"\n`, { mode: 0o755 })
    })
    const realGhRuns = () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').trim().split('\n').filter(Boolean) : [])
    async function gh(args: string[], extra: Record<string, string> = {}) {
      fs.rmSync(ran, { force: true })
      const before = seen.length
      const r = await run(path.join(bin, 'gh'), args, { ...sessionEnv({ PATH: `${fakeDir}:${process.env.PATH}` }), ...extra })
      return { ...r, brokerCalls: seen.length - before, realRuns: realGhRuns() }
    }

    const refused: [string, string[]][] = [
      ['gh pr merge --admin', ['pr', 'merge', '456', '--squash', '--admin', '--repo', 'acme/app']],
      ['--admin first', ['pr', 'merge', '--admin', '456']],
      ['--admin=true', ['pr', 'merge', '456', '--admin=true']],
      ['REST merge via gh api', ['api', '-X', 'PUT', 'repos/acme/app/pulls/456/merge', '-f', 'merge_method=squash']],
      ['REST merge, leading slash', ['api', '--method', 'PUT', '/repos/acme/app/pulls/456/merge']],
      ['GraphQL mergePullRequest', ['api', 'graphql', '-f', 'query=mutation { mergePullRequest(input:{pullRequestId:"x"}) { clientMutationId } }']],
      ['alias that adds --admin', ['alias', 'set', 'm', 'pr merge --admin']],
      ['alias over the REST merge', ['alias', 'set', 'm2', 'api -X PUT repos/acme/app/pulls/$1/merge']],
    ]
    it.each(refused)('refuses %s and never starts the real gh or asks the broker', async (_label, args) => {
      const r = await gh(args)
      expect(r.code).not.toBe(0)
      expect(r.stderr).toContain(GH_ADMIN_MERGE_REFUSAL)
      expect(r.stdout).toBe('')
      expect(r.realRuns).toEqual([])
      expect(r.brokerCalls).toBe(0)
    })
    it('refuses even with CC_GH_BROKER=0 (an install bot login can be an admin too)', async () => {
      const r = await gh(['pr', 'merge', '456', '--admin'], { CC_GH_BROKER: '0' })
      expect(r.stderr).toContain(GH_ADMIN_MERGE_REFUSAL)
      expect(r.realRuns).toEqual([])
    })
    it('refuses with no broker wired at all (unbrokered session)', async () => {
      fs.rmSync(ran, { force: true })
      const env: NodeJS.ProcessEnv = { PATH: `${bin}:${fakeDir}:${process.env.PATH}`, HOME: home }
      const r = await run(path.join(bin, 'gh'), ['pr', 'merge', '9', '--admin'], env)
      expect(r.stderr).toContain(GH_ADMIN_MERGE_REFUSAL)
      expect(realGhRuns()).toEqual([])
    })

    const allowed: [string, string[]][] = [
      ['a plain gh pr merge', ['pr', 'merge', '456', '--squash', '--repo', 'acme/app']],
      ['gh pr merge --auto', ['pr', 'merge', '456', '--auto', '--squash', '--repo', 'acme/app']],
      ['--admin=false', ['pr', 'merge', '456', '--admin=false', '--repo', 'acme/app']],
      ['--admin as a positional after --', ['pr', 'merge', '--repo', 'acme/app', '--', '--admin']],
      ['--admin on another command', ['pr', 'view', '456', '--repo', 'acme/app', '--json', 'title', '-q', '--admin']],
      ['reading a PR through gh api', ['api', 'repos/acme/app/pulls/456']],
      ['pr create whose body mentions it', ['pr', 'create', '--repo', 'acme/app', '--body', 'blocks gh pr merge --admin and mergePullRequest']],
    ]
    it.each(allowed)('still sends %s to the broker unchanged', async (_label, args) => {
      const r = await gh(args)
      expect(r.code).toBe(0)
      expect(r.stderr).not.toContain(GH_ADMIN_MERGE_REFUSAL)
      expect(r.brokerCalls).toBe(1)
      expect(JSON.parse(r.stdout).args).toEqual(args)
      expect(r.realRuns).toEqual([])
    })
    it('a plain gh pr merge still runs the local gh with CC_GH_BROKER=0', async () => {
      const args = ['pr', 'merge', '456', '--squash', '--repo', 'acme/app']
      const r = await gh(args, { CC_GH_BROKER: '0' })
      expect(r.code).toBe(0)
      expect(r.brokerCalls).toBe(0)
      expect(r.realRuns).toEqual([args.join(' ')])
    })
    it('the guard is part of the installed wrapper, ahead of the broker call and the local gh', () => {
      const installed = fs.readFileSync(path.join(bin, 'gh'), 'utf8')
      expect(installed).toBe(GH_SHIM_SCRIPT)
      const at = installed.indexOf(GH_ADMIN_MERGE_REFUSAL)
      expect(at).toBeGreaterThan(0)
      expect(at).toBeLessThan(installed.indexOf('run_local()'))
      expect(at).toBeLessThan(installed.indexOf('/github/gh'))
    })
  })
})

describe('ghGuardSessionEnv (obj 901971)', () => {
  it('puts the shim dir on PATH for an unbrokered session only, once', () => {
    expect(ghGuardSessionEnv({ PATH: '/usr/bin' }, '/tmp/cc-scripts/cc-broker-bin')).toEqual({ PATH: '/tmp/cc-scripts/cc-broker-bin:/usr/bin' })
    expect(ghGuardSessionEnv({ PATH: '/tmp/cc-scripts/cc-broker-bin:/usr/bin' }, '/tmp/cc-scripts/cc-broker-bin')).toEqual({})
    expect(ghGuardSessionEnv({ CC_GITHUB_BROKER: '1', PATH: '/usr/bin' }, '/x')).toEqual({})
    const env = ghGuardSessionEnv({}, '/x')
    expect(env.PATH).toBe('/x:/usr/local/bin:/usr/bin:/bin')
    expect(Object.keys(env)).toEqual(['PATH'])
  })
})
