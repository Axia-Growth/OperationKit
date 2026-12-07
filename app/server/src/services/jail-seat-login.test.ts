/**
 * obj 902436 — the Neon (Google AI) seat sign-in must be readable by the jail
 * user (uid 1000) once the session-start staging has run, without touching the
 * live seat dir and without following a symlink on either side.
 *
 * The fixture "token" below is a fake string; no real credential is used.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  seatLoginStageDir,
  stageSeatLoginForJail,
  sweepStaleSeatLogins,
  STAGE_SESSION_MARKER,
} from './jail-seat-login.js'
import { JAIL_UID, JAIL_GID, type JailOwnershipOps } from './jail-workspace.js'
import { seatJailMount } from './seat-credentials.js'

const APP_UID = 1001 // ccuser: owner of the live seat HOME
const APP_GID = 1001
const FAKE_TOKEN = 'fixture-not-a-real-google-token'
const TARGET = '/home/jailuser/.gemini'

let tmp: string
let seatGemini: string
let root: string
/** Simulated owners: what chown WOULD have set (the test process is not root). */
let owners: Map<string, { uid: number; gid: number }>
let chownCalls: string[]
let chmodCalls: string[]

/** The owner helper's ops, as a root control plane, with chown recorded instead of performed. */
function rootOps(): JailOwnershipOps {
  return {
    isRoot: () => true,
    chownSync: (p, uid, gid) => { chownCalls.push(p); owners.set(p, { uid, gid }) },
    chmodSync: (p, mode) => { chmodCalls.push(p); fs.chmodSync(p, mode) },
  }
}

function statAs(p: string): { mode: number; uid: number; gid: number } {
  const st = fs.lstatSync(p)
  const o = owners.get(p) ?? { uid: st.uid, gid: st.gid }
  return { mode: st.mode, ...o }
}

function allows(p: string, uid: number, gid: number, bit: 4 | 2 | 1): boolean {
  const { mode, uid: ou, gid: og } = statAs(p)
  if (ou === uid) return ((mode >> 6) & bit) !== 0
  if (og === gid) return ((mode >> 3) & bit) !== 0
  return (mode & bit) !== 0
}

/**
 * Could uid:gid read `file` through the bind rooted at `bindRoot`? Every dir
 * from the bind root down needs `x`, the file needs `r`.
 */
function readableBy(bindRoot: string, file: string, uid: number, gid: number): boolean {
  const rel = path.relative(bindRoot, path.dirname(file))
  const dirs = [bindRoot]
  if (rel) {
    let cur = bindRoot
    for (const seg of rel.split(path.sep)) { cur = path.join(cur, seg); dirs.push(cur) }
  }
  return dirs.every(d => allows(d, uid, gid, 1)) && allows(file, uid, gid, 4)
}

function listFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    const st = fs.lstatSync(p)
    if (st.isDirectory()) out.push(...listFiles(p))
    else out.push(p)
  }
  return out
}

/** A signed-in seat ~/.gemini the way agy leaves it: app-user owned, 0700 dirs, 0600 files. */
function makeSeat(): void {
  const cli = path.join(seatGemini, 'antigravity-cli')
  fs.mkdirSync(cli, { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(cli, 'antigravity-oauth-token'), FAKE_TOKEN, { mode: 0o600 })
  fs.writeFileSync(path.join(cli, 'settings.json'), JSON.stringify({ modelProvider: 'google-oauth' }), { mode: 0o600 })
  fs.writeFileSync(path.join(seatGemini, 'installation_id'), 'fixture-install-id', { mode: 0o600 })
  for (const p of [seatGemini, cli, ...listFiles(seatGemini)]) owners.set(p, { uid: APP_UID, gid: APP_GID })
  fs.chmodSync(seatGemini, 0o700)
}

function stage(sessionId = 'cc-902436-1', objectiveId: number | string = 902436) {
  return stageSeatLoginForJail({ objectiveId, sessionId, mount: { source: seatGemini, target: TARGET }, root, ops: rootOps() })
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-login-'))
  seatGemini = path.join(tmp, 'seat-home', '.gemini')
  root = path.join(tmp, 'seat-logins')
  owners = new Map()
  chownCalls = []
  chmodCalls = []
  makeSeat()
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('the Neon seat mount asks for a jail-readable copy', () => {
  it('Antigravity seats set copyForJailUser; Codex and Grok mounts are unchanged', () => {
    const base = { homeDir: '/home/app/seat-x', credentialKind: 'cli_login' as const }
    expect(seatJailMount({ ...base, kind: 'antigravity' })).toEqual({ source: '/home/app/seat-x/.gemini', target: TARGET, copyForJailUser: true })
    expect(seatJailMount({ ...base, kind: 'codex' })).toEqual({ source: '/home/app/seat-x/.codex', target: '/home/jailuser/.codex' })
    expect(seatJailMount({ ...base, kind: 'grok' })).toEqual({ source: '/home/app/seat-x/.grok', target: '/home/jailuser/.grok' })
  })
})

describe('stageSeatLoginForJail: uid 1000 can read the mounted Google seat files', () => {
  it('BEFORE: the live seat dir (app user, 0700/0600) is not readable by the jail user', () => {
    const token = path.join(seatGemini, 'antigravity-cli', 'antigravity-oauth-token')
    expect(readableBy(seatGemini, token, JAIL_UID, JAIL_GID)).toBe(false)
    expect(readableBy(seatGemini, token, APP_UID, APP_GID)).toBe(true)
  })

  it('AFTER: every staged file is owned by the jail uid, 0600 in 0700 dirs, and readable + writable by it only', () => {
    const r = stage()
    expect(r.mount.target).toBe(TARGET)
    expect(r.mount.source).toBe(path.join(seatLoginStageDir(902436, seatGemini, root), '.gemini'))
    const files = listFiles(r.mount.source)
    expect(files.map(f => path.relative(r.mount.source, f)).sort()).toEqual([
      'antigravity-cli/antigravity-oauth-token', 'antigravity-cli/settings.json', 'installation_id',
    ])
    expect(r.copied).toBe(3)
    for (const f of files) {
      expect(statAs(f).uid).toBe(JAIL_UID)
      expect(statAs(f).gid).toBe(JAIL_GID)
      expect(fs.lstatSync(f).mode & 0o777).toBe(0o600)
      expect(readableBy(r.mount.source, f, JAIL_UID, JAIL_GID)).toBe(true)
      expect(allows(f, JAIL_UID, JAIL_GID, 2)).toBe(true) // agy may refresh its token
      // Nobody else: neither another uid nor the "other" bits.
      expect(readableBy(r.mount.source, f, 4242, 4242)).toBe(false)
    }
    for (const d of [r.mount.source, path.join(r.mount.source, 'antigravity-cli')]) {
      expect(statAs(d).uid).toBe(JAIL_UID)
      expect(fs.lstatSync(d).mode & 0o777).toBe(0o700)
    }
    // Same bytes as the seat (compared, never printed).
    expect(fs.readFileSync(path.join(r.mount.source, 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')).toBe(FAKE_TOKEN)
  })

  it('the stage dir and its marker stay control-plane owned and are not handed to the jail', () => {
    const r = stage('cc-902436-abc')
    expect(chownCalls).not.toContain(r.stageDir)
    expect(chownCalls).not.toContain(path.join(r.stageDir, STAGE_SESSION_MARKER))
    expect(fs.lstatSync(r.stageDir).mode & 0o777).toBe(0o711)
    expect(fs.readFileSync(path.join(r.stageDir, STAGE_SESSION_MARKER), 'utf8').trim()).toBe('cc-902436-abc')
  })

  it('never changes the live seat dir: no chown/chmod on it, same modes, same bytes', () => {
    const before = listFiles(seatGemini).map(f => [f, fs.lstatSync(f).mode, fs.readFileSync(f, 'utf8')])
    const dirMode = fs.lstatSync(seatGemini).mode
    stage()
    for (const p of [...chownCalls, ...chmodCalls]) expect(p.startsWith(seatGemini + path.sep) || p === seatGemini).toBe(false)
    expect(listFiles(seatGemini).map(f => [f, fs.lstatSync(f).mode, fs.readFileSync(f, 'utf8')])).toEqual(before)
    expect(fs.lstatSync(seatGemini).mode).toBe(dirMode)
  })

  it('a re-stage takes the seat\'s fresh sign-in and keeps the jail\'s own conversation files (resume works)', () => {
    const first = stage('cc-902436-1')
    // The previous jail wrote agy conversation state into its copy.
    const conv = path.join(first.mount.source, 'antigravity-cli', 'conversations', 'abc.json')
    fs.mkdirSync(path.dirname(conv), { recursive: true })
    fs.writeFileSync(conv, '{"turns":1}')
    // The owner signed the seat in again (later than the first copy).
    const seatToken = path.join(seatGemini, 'antigravity-cli', 'antigravity-oauth-token')
    fs.writeFileSync(seatToken, FAKE_TOKEN + '-v2', { mode: 0o600 })
    const later = new Date(Date.now() + 60_000)
    fs.utimesSync(seatToken, later, later)
    const second = stage('cc-902436-2')
    expect(second.mount.source).toBe(first.mount.source)
    expect(fs.readFileSync(path.join(second.mount.source, 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')).toBe(FAKE_TOKEN + '-v2')
    expect(fs.readFileSync(conv, 'utf8')).toBe('{"turns":1}')
  })

  it('keeps a token agy refreshed inside the jail when the seat file is older, and never writes it back', () => {
    const first = stage('cc-902436-1')
    const tokenCopy = path.join(first.mount.source, 'antigravity-cli', 'antigravity-oauth-token')
    const seatToken = path.join(seatGemini, 'antigravity-cli', 'antigravity-oauth-token')
    // Unchanged seat: the second stage copies nothing again.
    expect(stage('cc-902436-2').copied).toBe(0)
    // agy refreshed its access token inside the jail (newer than the seat's file).
    fs.writeFileSync(tokenCopy, FAKE_TOKEN + '-refreshed-in-jail')
    const later = new Date(Date.now() + 60_000)
    fs.utimesSync(tokenCopy, later, later)
    const third = stage('cc-902436-3')
    expect(third.kept).toBe(3)
    expect(fs.readFileSync(tokenCopy, 'utf8')).toBe(FAKE_TOKEN + '-refreshed-in-jail')
    expect(fs.readFileSync(seatToken, 'utf8')).toBe(FAKE_TOKEN)
  })

  it('one stage per card and per seat', () => {
    expect(seatLoginStageDir(1, '/home/app/a/.gemini', root)).not.toBe(seatLoginStageDir(2, '/home/app/a/.gemini', root))
    expect(seatLoginStageDir(1, '/home/app/a/.gemini', root)).not.toBe(seatLoginStageDir(1, '/home/app/b/.gemini', root))
    expect(() => seatLoginStageDir('../x', '/home/app/a/.gemini', root)).toThrow(/invalid objective id/)
  })
})

describe('stageSeatLoginForJail never follows a symlink', () => {
  it('skips a symlink inside the seat dir (it could point anywhere on the host)', () => {
    const outside = path.join(tmp, 'host-secret.txt')
    fs.writeFileSync(outside, 'host-only')
    fs.symlinkSync(outside, path.join(seatGemini, 'link-out'))
    const r = stage()
    expect(fs.existsSync(path.join(r.mount.source, 'link-out'))).toBe(false)
    expect(r.skipped).toBe(1)
  })

  it('replaces a symlink the jail planted in the stage instead of writing or chowning through it', () => {
    const first = stage()
    const outsideFile = path.join(tmp, 'host-file.txt')
    const outsideDir = path.join(tmp, 'host-dir')
    fs.writeFileSync(outsideFile, 'untouched')
    fs.mkdirSync(outsideDir)
    // A jail that controls its copy swaps the token for a link to a host file,
    // and a dir for a link to a host dir.
    const tokenCopy = path.join(first.mount.source, 'antigravity-cli', 'antigravity-oauth-token')
    fs.rmSync(tokenCopy)
    fs.symlinkSync(outsideFile, tokenCopy)
    fs.rmSync(path.join(first.mount.source, 'installation_id'))
    fs.symlinkSync(outsideDir, path.join(first.mount.source, 'installation_id'))
    chownCalls = []
    chmodCalls = []

    const second = stage('cc-902436-2')
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('untouched')
    expect(fs.readdirSync(outsideDir)).toEqual([])
    expect(fs.lstatSync(tokenCopy).isSymbolicLink()).toBe(false)
    expect(fs.readFileSync(tokenCopy, 'utf8')).toBe(FAKE_TOKEN)
    for (const p of [...chownCalls, ...chmodCalls]) {
      expect(p.startsWith(outsideDir)).toBe(false)
      expect(p).not.toBe(outsideFile)
    }
    expect(fs.lstatSync(path.join(second.mount.source, 'installation_id')).isFile()).toBe(true)
  })

  it('replaces a symlinked login dir in the stage', () => {
    const outsideDir = path.join(tmp, 'host-dir')
    fs.mkdirSync(outsideDir)
    const stageDir = seatLoginStageDir(902436, seatGemini, root)
    fs.mkdirSync(stageDir, { recursive: true })
    fs.symlinkSync(outsideDir, path.join(stageDir, '.gemini'))
    const r = stage()
    expect(fs.lstatSync(r.mount.source).isDirectory()).toBe(true)
    expect(fs.readdirSync(outsideDir)).toEqual([])
  })

  it('fails closed (no stage, clear reason) when the seat login dir is missing or a symlink', () => {
    const missing = path.join(tmp, 'nope', '.gemini')
    expect(() => stageSeatLoginForJail({ objectiveId: 1, sessionId: 's1', mount: { source: missing, target: TARGET }, root, ops: rootOps() }))
      .toThrow(/missing or not a directory/)
    const link = path.join(tmp, 'link-home', '.gemini')
    fs.mkdirSync(path.dirname(link))
    fs.symlinkSync(seatGemini, link)
    expect(() => stageSeatLoginForJail({ objectiveId: 1, sessionId: 's1', mount: { source: link, target: TARGET }, root, ops: rootOps() }))
      .toThrow(/missing or not a directory/)
  })
})

describe('sweepStaleSeatLogins', () => {
  it('removes an unused stage after the max age, keeps a fresh one and one whose session is live', () => {
    const old = stage('cc-1-old', 1).stageDir
    const live = stage('cc-2-live', 2).stageDir
    const fresh = stage('cc-3-fresh', 3).stageDir
    const now = Date.now()
    const past = new Date(now - 48 * 3600_000)
    fs.utimesSync(old, past, past)
    fs.utimesSync(live, past, past)
    const r = sweepStaleSeatLogins({ liveSessionIds: ['cc-2-live'], root, now, maxAgeMin: 1440 })
    expect(r.removed).toEqual([path.basename(old)])
    expect(fs.existsSync(old)).toBe(false)
    expect(fs.existsSync(live)).toBe(true)
    expect(fs.existsSync(fresh)).toBe(true)
  })

  it('is a no-op when the root does not exist', () => {
    expect(sweepStaleSeatLogins({ liveSessionIds: [], root: path.join(tmp, 'absent') })).toEqual({ scanned: 0, removed: [] })
  })
})

// A REAL uid switch needs root (CI containers that run as root, the host).
// It proves the same thing with the kernel instead of the permission model.
describe.runIf(typeof process.getuid === 'function' && process.getuid() === 0)('as root: a real uid 1000 process reads the staged sign-in', () => {
  it('uid 1000 reads the staged token; the live 0600 app-user file stays unreadable to it', () => {
    const token = path.join(seatGemini, 'antigravity-cli', 'antigravity-oauth-token')
    for (const p of [seatGemini, path.dirname(token), ...listFiles(seatGemini)]) fs.chownSync(p, APP_UID, APP_GID)
    fs.chmodSync(tmp, 0o755)
    fs.chmodSync(path.join(tmp, 'seat-home'), 0o755)
    const r = stageSeatLoginForJail({ objectiveId: 902436, sessionId: 'cc-real', mount: { source: seatGemini, target: TARGET }, root })
    const read = (file: string) => spawnSync(process.execPath, ['-e', `require('fs').readFileSync(${JSON.stringify(file)}); process.stdout.write('ok')`], { uid: JAIL_UID, gid: JAIL_GID, encoding: 'utf8' })
    // In the jail the bind root is the login dir itself; on the host the jail
    // uid also needs x on the root-owned stage parents (0711).
    expect(read(path.join(r.mount.source, 'antigravity-cli', 'antigravity-oauth-token')).stdout).toBe('ok')
    expect(read(token).status).not.toBe(0)
  })
})
