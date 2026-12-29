/**
 * Flag routing for SESSION_ISOLATION, exercised through the REAL spawn entry
 * point (`spawnInTmux`) rather than a re-implementation of it. Only the two
 * process-spawning edges are faked: `execSync` (tmux) and `execFileSync`
 * (docker). Everything else — script generation, path planning, the fail-closed
 * branch — is the shipped code.
 *
 * The three properties under test:
 *   1. flag unset / `tmux`  → `tmux new-session` runs, docker is never touched.
 *   2. flag `docker`        → `docker run` with the proven isolation argv runs,
 *                             and `tmux new-session` is NEVER executed on the host.
 *   3. flag `docker` + docker failure → THROWS. No fallback to unsandboxed tmux.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const execSyncCalls: string[] = []
const execFileSyncCalls: Array<{ file: string; argv: string[] }> = []
let dockerRunResult: () => string = () => 'abc123def456\n'

vi.mock('child_process', () => ({
  execSync: (cmd: string) => { execSyncCalls.push(String(cmd)); return Buffer.from('') },
  execFileSync: (file: string, argv: string[]) => {
    execFileSyncCalls.push({ file, argv })
    return dockerRunResult()
  },
}))
vi.mock('node:child_process', () => ({
  execFile: () => undefined,
  execSync: (cmd: string) => { execSyncCalls.push(String(cmd)); return Buffer.from('') },
  execFileSync: (file: string, argv: string[]) => {
    execFileSyncCalls.push({ file, argv })
    return dockerRunResult()
  },
}))

// obj 901974: the Secrets-store NAMES a reviewer wrapper unsets (no DB here).
let storeNames: string[] = []
vi.mock('./secrets-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./secrets-store.js')>()),
  secretStoreKeyNames: () => storeNames,
}))

let tmp: string
let originalIsolation: string | undefined
let originalScriptDir: string | undefined
let originalJailHomeRoot: string | undefined

function spawnOpts(root: string) {
  return {
    sessionId: 'cc-709080-1756400000000',
    objectiveId: 709080,
    homeDir: path.join(root, 'home'),
    workdir: path.join(root, 'worktree'),
    worktreeRoot: path.join(root, 'worktree'),
    prompt: 'do the thing',
    jsonlPath: path.join(root, 'transcripts', 'session.jsonl'),
    logPath: path.join(root, 'transcripts', 'session.log'),
    env: { CC_ACTING_USER_ID: '1', SOME_SECRET: 'value' },
  }
}

/** Fresh module graph so TMUX_SCRIPT_DIR / JAIL_HOME_ROOT pick up this test's env. */
async function loadSpawn() {
  vi.resetModules()
  return (await import('./session-tmux.js')).spawnInTmux
}

beforeEach(() => {
  execSyncCalls.length = 0
  execFileSyncCalls.length = 0
  storeNames = []
  dockerRunResult = () => 'abc123def456\n'
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jail-wiring-'))
  fs.mkdirSync(path.join(tmp, 'home'), { recursive: true })
  fs.mkdirSync(path.join(tmp, 'worktree'), { recursive: true })
  fs.mkdirSync(path.join(tmp, 'transcripts'), { recursive: true })
  fs.writeFileSync(path.join(tmp, 'transcripts', 'session.jsonl'), '{"type":"prompt"}\n')
  fs.writeFileSync(path.join(tmp, 'transcripts', 'session.log'), 'header\n')
  originalIsolation = process.env.SESSION_ISOLATION
  originalScriptDir = process.env.CC_SCRIPT_DIR
  originalJailHomeRoot = process.env.CC_JAIL_HOME_ROOT
  process.env.CC_SCRIPT_DIR = path.join(tmp, 'cc-scripts')
  process.env.CC_JAIL_HOME_ROOT = path.join(tmp, 'jail-homes')
  delete process.env.SESSION_ISOLATION
})

afterEach(() => {
  if (originalIsolation === undefined) delete process.env.SESSION_ISOLATION
  else process.env.SESSION_ISOLATION = originalIsolation
  if (originalScriptDir === undefined) delete process.env.CC_SCRIPT_DIR
  else process.env.CC_SCRIPT_DIR = originalScriptDir
  if (originalJailHomeRoot === undefined) delete process.env.CC_JAIL_HOME_ROOT
  else process.env.CC_JAIL_HOME_ROOT = originalJailHomeRoot
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('SESSION_ISOLATION unset / tmux → existing spawnInTmux path (live droplet default)', () => {
  it('spawns host tmux and never invokes docker when the flag is unset', async () => {
    const spawnInTmux = await loadSpawn()
    const name = spawnInTmux(spawnOpts(tmp))
    expect(name).toBe('cc-709080-1756400000000')
    expect(execSyncCalls.some((c) => c.includes('tmux new-session -d -s'))).toBe(true)
    expect(execSyncCalls.some((c) => c.includes('runuser -u ccuser'))).toBe(true)
    expect(execFileSyncCalls).toEqual([])
    expect(execSyncCalls.join(' ')).not.toContain('docker')
    // Wrapper script + prompt stay in the shared script dir; transcripts stay real files.
    expect(fs.existsSync(path.join(tmp, 'cc-scripts', 'cc-709080-1756400000000.sh'))).toBe(true)
    expect(fs.lstatSync(path.join(tmp, 'transcripts', 'session.jsonl')).isSymbolicLink()).toBe(false)
    expect(fs.existsSync(path.join(tmp, 'jail-homes'))).toBe(false)
  })

  it('behaves identically for the explicit `tmux` value', async () => {
    process.env.SESSION_ISOLATION = 'tmux'
    const spawnInTmux = await loadSpawn()
    spawnInTmux(spawnOpts(tmp))
    expect(execSyncCalls.some((c) => c.includes('tmux new-session -d -s'))).toBe(true)
    expect(execFileSyncCalls).toEqual([])
  })
})

describe('obj 901743 (issue #136): tmux wrapper holds no connector credential and is 0700', () => {
  it('the wrapper is owner-only (was 0777), unsets inherited connector credentials and exports none', async () => {
    const spawnInTmux = await loadSpawn()
    const opts = spawnOpts(tmp)
    spawnInTmux({ ...opts, env: { ...opts.env, GH_TOKEN: 'ghp_leakedFromCaller0000', GOOGLE_OAUTH_CLIENT_SECRET: 'GOCSPX-leak', CC_MCP_TOKEN_9: 'mcp-leak' } })
    const wrapper = path.join(tmp, 'cc-scripts', 'cc-709080-1756400000000.sh')
    expect(fs.statSync(wrapper).mode & 0o777).toBe(0o700)
    const body = fs.readFileSync(wrapper, 'utf8')
    expect(body).toContain('unset GH_TOKEN GITHUB_TOKEN GOOGLE_REFRESH_TOKEN GOOGLE_OAUTH_CLIENT_ID GOOGLE_OAUTH_CLIENT_SECRET')
    expect(body).toContain('CC_MCP_TOKEN_*) unset')
    for (const leak of ['ghp_leakedFromCaller0000', 'GOCSPX-leak', 'mcp-leak']) expect(body).not.toContain(leak)
    expect(body).toContain("export SOME_SECRET='value'")
    // obj 902561: the app container now carries the Access service token; a
    // tmux server env that inherited it must not hand it to the session.
    expect(body).toContain('unset CARD_BROWSER_CF_ACCESS_CLIENT_ID CARD_BROWSER_CF_ACCESS_CLIENT_SECRET')
  })

  it('a brokered card gets the git credential helper + gh shim, wired by env (no token)', async () => {
    const spawnInTmux = await loadSpawn()
    const opts = spawnOpts(tmp)
    spawnInTmux({ ...opts, env: { ...opts.env, CC_GITHUB_BROKER: '1', CC_SESSION_TOKEN: 'ccs_card', PATH: '/usr/bin:/bin' } })
    const bin = path.join(tmp, 'cc-scripts', 'cc-broker-bin')
    expect(fs.statSync(path.join(bin, 'gh')).mode & 0o777).toBe(0o755)
    expect(fs.statSync(path.join(bin, 'git-credential-cc')).mode & 0o777).toBe(0o755)
    const body = fs.readFileSync(path.join(tmp, 'cc-scripts', 'cc-709080-1756400000000.sh'), 'utf8')
    expect(body).toContain(`export PATH='${bin}:/usr/bin:/bin'`)
    expect(body).toContain("export GIT_CONFIG_KEY_0='credential.https://github.com.helper'")
    // obj 901943: github.com goes through the broker's git relay; the helper answers for the broker only.
    expect(body).toMatch(/export GIT_CONFIG_KEY_1='url\.http:\/\/localhost:\d+\/api\/session-broker\/github\/git\/\.insteadOf'/)
    expect(body).toContain("export GIT_CONFIG_VALUE_1='https://github.com/'")
    expect(body).toMatch(/export GIT_CONFIG_KEY_5='credential\.http:\/\/localhost:\d+\.helper'/)
    expect(body).toContain(`export GIT_CONFIG_VALUE_5='!sh ${bin}/git-credential-cc'`)
    expect(body).toContain("export CC_CONNECTOR_BROKER_URL='http://localhost:")
    expect(body).not.toMatch(/export (GH_TOKEN|GITHUB_TOKEN)=/)
  })

  it('jail mode: the shims live in the jail HOME and the guest PATH points there', async () => {
    process.env.SESSION_ISOLATION = 'docker'
    const spawnInTmux = await loadSpawn()
    const opts = spawnOpts(tmp)
    spawnInTmux({ ...opts, env: { ...opts.env, CC_GITHUB_BROKER: '1', CC_SESSION_TOKEN: 'ccs_card', PATH: '/usr/bin:/bin' } })
    const homeBin = path.join(tmp, 'jail-homes', 'cc-709080-1756400000000', '.cc', 'cc-broker-bin')
    expect(fs.existsSync(path.join(homeBin, 'gh'))).toBe(true)
    expect(fs.existsSync(path.join(homeBin, 'git-credential-cc'))).toBe(true)
  })
})

describe('obj 901974: a reviewer wrapper holds no service secret or store connection string', () => {
  // FAKE values, made up for this test.
  const LEAKS = {
    DATABASE_URL: 'postgres://fake-db-901974.example.invalid/app',
    EB_KEY_ACME: 'fake-eb-key-901974',
    GHL_API: 'fake-ghl-901974',
    STRIPE_SECRET_KEY: 'fake-stripe-901974',
  }
  const reviewerOpts = () => {
    const opts = spawnOpts(tmp)
    return {
      ...opts,
      reviewerEnv: true,
      env: {
        CC_ACTING_USER_ID: '1',
        CC_SESSION_TOKEN: 'ccs_card',
        TESTCRED_E2E_PASS: 'fake-nonprod-test-login',
        ...LEAKS,
      },
    }
  }

  it('tmux mode: exports none of them, unsets every store name and sweeps inherited secrets before its exports', async () => {
    storeNames = ['DATABASE_URL', 'EB_KEY_ACME', 'GHL_API', 'BOOKING_DOMAIN']
    const spawnInTmux = await loadSpawn()
    spawnInTmux(reviewerOpts())
    const body = fs.readFileSync(path.join(tmp, 'cc-scripts', 'cc-709080-1756400000000.sh'), 'utf8')
    for (const [k, v] of Object.entries(LEAKS)) {
      expect(body).not.toContain(v)
      expect(body).not.toMatch(new RegExp(`^export ${k}=`, 'm'))
    }
    expect(body).toContain('unset BOOKING_DOMAIN DATABASE_URL EB_KEY_ACME GHL_API')
    expect(body).toMatch(/for __cc_v in \$\(compgen -e\).*\*DATABASE\*.*\*TOKEN\*/)
    // What the reviewer runs on is exported AFTER the sweep, so it survives it.
    const sweep = body.indexOf('__cc_u=')
    const exportToken = body.indexOf("export CC_SESSION_TOKEN='ccs_card'")
    expect(sweep).toBeGreaterThan(0)
    expect(exportToken).toBeGreaterThan(sweep)
    expect(body).toContain("export TESTCRED_E2E_PASS='fake-nonprod-test-login'")
  })

  it('a worker wrapper is unchanged: no reviewer sweep', async () => {
    storeNames = ['DATABASE_URL']
    const spawnInTmux = await loadSpawn()
    spawnInTmux(spawnOpts(tmp))
    const body = fs.readFileSync(path.join(tmp, 'cc-scripts', 'cc-709080-1756400000000.sh'), 'utf8')
    expect(body).not.toContain('obj 901974')
    expect(body).not.toContain('unset DATABASE_URL')
    expect(body).toContain("export SOME_SECRET='value'")
  })

  it('jail mode: the jail wrapper (and so its env) holds none of them', async () => {
    process.env.SESSION_ISOLATION = 'docker'
    storeNames = ['DATABASE_URL', 'EB_KEY_ACME', 'GHL_API']
    const spawnInTmux = await loadSpawn()
    spawnInTmux(reviewerOpts())
    const script = fs.readFileSync(
      path.join(tmp, 'jail-homes', 'cc-709080-1756400000000', '.cc', 'cc-709080-1756400000000.sh'),
      'utf8',
    )
    for (const v of Object.values(LEAKS)) expect(script).not.toContain(v)
    expect(script).toContain("export CC_SESSION_TOKEN='ccs_card'")
    const runCall = execFileSyncCalls.find((c) => c.argv[0] === 'run')!
    for (const v of Object.values(LEAKS)) expect(runCall.argv.join(' ')).not.toContain(v)
  })
})

describe('SESSION_ISOLATION=docker → createSessionJail path', () => {
  it('docker-runs the jail with the proven isolation argv and no host tmux', async () => {
    process.env.SESSION_ISOLATION = 'docker'
    const spawnInTmux = await loadSpawn()
    const name = spawnInTmux(spawnOpts(tmp))
    expect(name).toBe('cc-709080-1756400000000')

    const runCall = execFileSyncCalls.find((c) => c.argv[0] === 'run')
    expect(runCall).toBeDefined()
    expect(runCall!.file).toBe('docker')
    const argv = runCall!.argv

    // Isolation contract, asserted on the ACTUAL wired argv.
    expect(argv).toContain('ok-jail-709080')
    expect(argv[argv.indexOf('--cap-drop') + 1]).toBe('ALL')
    expect(argv[argv.indexOf('--security-opt') + 1]).toBe('no-new-privileges')
    expect(argv[argv.indexOf('--user') + 1]).toBe('1000:1000')
    expect(argv[argv.indexOf('--restart') + 1]).toBe('no')
    const flat = argv.join(' ')
    expect(flat).not.toContain('docker.sock')
    expect(flat).not.toContain('/var/run')
    expect(flat).not.toContain('/home/operator')
    expect(flat).not.toContain('/home/ccuser-')
    for (const bad of ['--privileged', '--pid=host', '--network=host', '--net=host', '--ipc=host', '--userns=host']) {
      expect(argv).not.toContain(bad)
    }
    // Exactly two binds: the worktree and this session's own HOME.
    expect(argv.filter((a, i, all) => all[i - 1] === '--mount')).toEqual([
      `type=bind,source=${path.join(tmp, 'worktree')},target=/workspace,bind-propagation=rprivate`,
      `type=bind,source=${path.join(tmp, 'jail-homes', 'cc-709080-1756400000000')},target=/home/jailuser,bind-propagation=rprivate`,
    ])
    // tmux runs INSIDE the jail, not on the host.
    expect(argv.join(' ')).toContain('tmux new-session -d -s')
    expect(execSyncCalls.some((c) => c.includes('tmux new-session'))).toBe(false)

    // Env is handed over via --env-file inside the HOME bind, not a third mount.
    const envFile = argv[argv.indexOf('--env-file') + 1]
    expect(envFile.startsWith(path.join(tmp, 'jail-homes'))).toBe(true)
    // obj 900038: and it is GONE once `docker run` has returned. The daemon
    // consumes --env-file once at container-create time, so leaving a plaintext
    // dump of every injected secret on the shared host /tmp bought nothing.
    expect(fs.existsSync(envFile)).toBe(false)

    // Wrapper script lives in the HOME bind and references container-side paths only.
    const script = fs.readFileSync(
      path.join(tmp, 'jail-homes', 'cc-709080-1756400000000', '.cc', 'cc-709080-1756400000000.sh'),
      'utf8',
    )
    // obj 900038: the workdir is logged BEFORE the cd, and the cd is guarded.
    expect(script).toContain('CC_WORKDIR="/workspace"')
    expect(script).toContain('if ! cd "$CC_WORKDIR"')
    expect(script).toContain('STARTUP-FAILURE')
    expect(script).toContain('/home/jailuser/.cc/')
    expect(script).not.toContain('/home/operator')
  })

  it('FAILS CLOSED: a docker-run failure throws and never falls back to host tmux', async () => {
    process.env.SESSION_ISOLATION = 'docker'
    dockerRunResult = () => {
      const e = new Error('spawn docker ENOENT') as Error & { stderr: string }
      e.stderr = 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock'
      throw e
    }
    const spawnInTmux = await loadSpawn()
    expect(() => spawnInTmux(spawnOpts(tmp))).toThrow(/refusing to fall back to unsandboxed tmux/)
    expect(execSyncCalls.some((c) => c.includes('tmux new-session'))).toBe(false)
  })

  it('FAILS CLOSED: no objectiveId means no jail name, so no spawn at all', async () => {
    process.env.SESSION_ISOLATION = 'docker'
    const spawnInTmux = await loadSpawn()
    const { objectiveId: _drop, ...noId } = spawnOpts(tmp)
    expect(() => spawnInTmux(noId)).toThrow(/no objectiveId/)
    expect(execSyncCalls.some((c) => c.includes('tmux new-session'))).toBe(false)
    expect(execFileSyncCalls.some((c) => c.argv[0] === 'run')).toBe(false)
  })
})

describe('transcript redaction pipe (obj 715532)', () => {
  const scriptPath = () => path.join(tmp, 'cc-scripts', 'cc-709080-1756400000000.sh')

  it('tmux mode: stdout is piped through the redaction filter before the jsonl, exit code from the CLI', async () => {
    const spawnInTmux = await loadSpawn()
    spawnInTmux({ ...spawnOpts(tmp), env: { CC_ACTING_USER_ID: '1', SUPABASE_SERVICE_ROLE_KEY: "sbsr_value_long_enough_1234" } })
    const script = fs.readFileSync(scriptPath(), 'utf8')
    const filter = path.join(tmp, 'cc-scripts', 'cc-redact-stream.mjs')
    expect(fs.existsSync(filter)).toBe(true)
    expect(script).toContain(`2>> "${path.join(tmp, 'transcripts', 'session.log')}" | CC_REDACT_ENV_KEYS="SUPABASE_SERVICE_ROLE_KEY" "${process.execPath}" "${filter}" >> "${path.join(tmp, 'transcripts', 'session.jsonl')}"`)
    expect(script).toContain('EXIT_CODE=${PIPESTATUS[0]}')
    // Names only on the command line — the value stays in the exported env.
    expect(script.split('\n').filter(l => l.includes('cc-redact-stream')).join('\n')).not.toContain('sbsr_value_long_enough_1234')
  })

  it('CC_TRANSCRIPT_REDACT=0 restores the direct append', async () => {
    process.env.CC_TRANSCRIPT_REDACT = '0'
    try {
      const spawnInTmux = await loadSpawn()
      spawnInTmux(spawnOpts(tmp))
      const script = fs.readFileSync(scriptPath(), 'utf8')
      expect(script).not.toContain('cc-redact-stream')
      expect(script).toContain('EXIT_CODE=$?')
    } finally {
      delete process.env.CC_TRANSCRIPT_REDACT
    }
  })

  it('jail mode: no filter (not mounted there); the read path covers it', async () => {
    process.env.SESSION_ISOLATION = 'docker'
    const spawnInTmux = await loadSpawn()
    spawnInTmux(spawnOpts(tmp))
    const script = fs.readFileSync(
      path.join(tmp, 'jail-homes', 'cc-709080-1756400000000', '.cc', 'cc-709080-1756400000000.sh'),
      'utf8',
    )
    expect(script).not.toContain('cc-redact-stream')
  })
})

describe('jail transcript link happens BEFORE the jail starts (no-output regression)', () => {
  // Real-world failure: the jail's wrapper opens '>> .cc/<sid>.jsonl' as soon as
  // docker run returns. linkTranscript used to run AFTER that and unlink +
  // recreate the jail-side file, so the CLI wrote every event into an unlinked
  // inode (or the recreate hit EEXIST and the canonical link was never made).
  // The card then saw an empty session ("no output") and cleanup deleted the
  // real output with the jail HOME.
  it('output the CLI writes after docker run is visible through the canonical transcript', async () => {
    process.env.SESSION_ISOLATION = 'docker'
    const opts = spawnOpts(tmp)
    const jailJsonl = path.join(tmp, 'jail-homes', opts.sessionId, '.cc', `${opts.sessionId}.jsonl`)
    let wrapperFd: number | undefined
    let linkedAtDockerRun: boolean | undefined
    dockerRunResult = () => {
      // What the wrapper does the instant the container is up: open the sink.
      linkedAtDockerRun = fs.lstatSync(opts.jsonlPath).isSymbolicLink()
      wrapperFd = fs.openSync(jailJsonl, 'a')
      return 'abc123def456\n'
    }
    const spawnInTmux = await loadSpawn()
    spawnInTmux(opts)
    expect(linkedAtDockerRun).toBe(true)
    expect(wrapperFd).toBeDefined()
    fs.writeSync(wrapperFd!, '{"type":"result","result":"done"}\n')
    fs.closeSync(wrapperFd!)
    const canonical = fs.readFileSync(opts.jsonlPath, 'utf8')
    expect(canonical).toContain('{"type":"prompt"}')
    expect(canonical).toContain('"type":"result"')
    expect(fs.realpathSync(opts.jsonlPath)).toBe(fs.realpathSync(jailJsonl))
  })
})

describe('re-linking an already linked jail transcript (port of public PR 189)', () => {
  it('a respawn / resume of the same session keeps the jail file and what was written to it', async () => {
    process.env.SESSION_ISOLATION = 'docker'
    const opts = spawnOpts(tmp)
    const sid = opts.sessionId
    const jailJsonl = path.join(tmp, 'jail-homes', sid, '.cc', `${sid}.jsonl`)
    const spawnInTmux = await loadSpawn()
    spawnInTmux(opts)
    fs.appendFileSync(jailJsonl, '{"type":"assistant"}\n')
    const ino = fs.statSync(jailJsonl).ino
    spawnInTmux(opts)
    expect(fs.statSync(jailJsonl).ino).toBe(ino)
    expect(fs.readFileSync(opts.jsonlPath, 'utf8')).toContain('{"type":"assistant"}')
  })
})
