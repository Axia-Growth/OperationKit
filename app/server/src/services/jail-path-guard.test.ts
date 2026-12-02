/**
 * obj 901945 (Neon audit N1) — the control plane must not read a host file on
 * a jailed session's behalf. Each case builds a throwaway jail-home root in a
 * temp dir with a stand-in "outside" file, and checks the read is DENIED.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// poller-ai-review pulls in the tmux/pty stack; nothing here spawns a terminal.
vi.mock('node-pty', () => ({ default: {}, spawn: () => { throw new Error('no pty in tests') } }))
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  JailPathEscapeError,
  isPathWithin,
  jailHomeAnchor,
  jailPathToHost,
  openTranscriptSync,
  readFileContained,
  readTranscriptSync,
  createTranscriptReadStream,
} from './jail-path-guard.js'
import { materializeTranscript } from './jail-home.js'
import { readReviewerScreenshot } from './poller-ai-review.js'
import { reviewShotsDir } from './session-reviewer-prompt.js'

let tmp: string
let root: string // stands in for JAIL_HOME_ROOT
let transcripts: string // stands in for TRANSCRIPT_DIR
let outside: string // a control-plane file no jail may read
const SID = 'cc-1-100'

function jailHome(sid = SID): { home: string; cc: string; jsonl: string; canonical: string } {
  const home = path.join(root, sid)
  const cc = path.join(home, '.cc')
  fs.mkdirSync(cc, { recursive: true })
  const jsonl = path.join(cc, `${sid}.jsonl`)
  const canonical = path.join(transcripts, `${sid}.jsonl`)
  return { home, cc, jsonl, canonical }
}

/** What session-tmux's linkTranscript does: canonical path → jail-home file. */
function linkCanonical(sid = SID): ReturnType<typeof jailHome> {
  const j = jailHome(sid)
  fs.writeFileSync(j.jsonl, '{"type":"system"}\n')
  fs.symlinkSync(j.jsonl, j.canonical)
  return j
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jail-guard-')))
  root = path.join(tmp, 'cc-jail-homes')
  transcripts = path.join(tmp, 'transcripts')
  fs.mkdirSync(root)
  fs.mkdirSync(transcripts)
  outside = path.join(tmp, 'control-plane-only.txt')
  fs.writeFileSync(outside, 'NOT-FOR-JAILS\n')
})
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }) })

describe('transcript reads stay inside the session jail HOME', () => {
  it('reads the session\'s own transcript through the canonical link', () => {
    const j = linkCanonical()
    expect(jailHomeAnchor(j.canonical, root)).toBe(j.home)
    expect(readTranscriptSync(j.canonical, 'utf-8', root)).toBe('{"type":"system"}\n')
  })

  it('denies a transcript replaced by a link to a file outside the jail map', () => {
    const j = linkCanonical()
    fs.rmSync(j.jsonl)
    fs.symlinkSync(outside, j.jsonl)
    expect(() => openTranscriptSync(j.canonical, root)).toThrow(JailPathEscapeError)
    expect(() => readTranscriptSync(j.canonical, 'utf-8', root)).toThrow(/outside its jail HOME/)
  })

  it('denies a `.cc` directory replaced by a link out of the HOME', () => {
    const j = linkCanonical()
    const elsewhere = path.join(tmp, 'elsewhere')
    fs.mkdirSync(elsewhere)
    fs.writeFileSync(path.join(elsewhere, `${SID}.jsonl`), 'NOT-FOR-JAILS\n')
    fs.rmSync(j.cc, { recursive: true })
    fs.symlinkSync(elsewhere, j.cc)
    expect(() => readTranscriptSync(j.canonical, 'utf-8', root)).toThrow(JailPathEscapeError)
  })

  it('denies a link into ANOTHER session\'s jail HOME', () => {
    const j = linkCanonical()
    const other = linkCanonical('cc-2-200')
    fs.rmSync(j.jsonl)
    fs.symlinkSync(other.jsonl, j.jsonl)
    expect(() => readTranscriptSync(j.canonical, 'utf-8', root)).toThrow(JailPathEscapeError)
  })

  it('denies a non-regular file (FIFO) without blocking', () => {
    const j = jailHome()
    execFileSync('mkfifo', [j.jsonl])
    fs.symlinkSync(j.jsonl, j.canonical)
    expect(() => readTranscriptSync(j.canonical, 'utf-8', root)).toThrow(/not a regular file/)
  })

  it('applies to the direct jail-home path too (resolveSessionTranscript fallback)', () => {
    const j = jailHome()
    fs.symlinkSync(outside, j.jsonl)
    expect(() => readTranscriptSync(j.jsonl, 'utf-8', root)).toThrow(JailPathEscapeError)
  })

  it('the stream reader is guarded the same way', () => {
    const j = linkCanonical()
    fs.rmSync(j.jsonl)
    fs.symlinkSync(outside, j.jsonl)
    expect(() => createTranscriptReadStream(j.canonical, { encoding: 'utf-8' }, root)).toThrow(JailPathEscapeError)
  })

  it('leaves non-jailed (tmux mode) transcripts alone', () => {
    const plain = path.join(transcripts, 'cc-3-300.jsonl')
    fs.writeFileSync(plain, 'x\n')
    expect(jailHomeAnchor(plain, root)).toBeNull()
    expect(readTranscriptSync(plain, 'utf-8', root)).toBe('x\n')
  })

  it('materializeTranscript never copies bytes from outside the jail HOME', () => {
    const j = linkCanonical()
    fs.rmSync(j.jsonl)
    fs.symlinkSync(outside, j.jsonl)
    expect(materializeTranscript(j.canonical, root)).toBe(true)
    const st = fs.lstatSync(j.canonical)
    expect(st.isSymbolicLink()).toBe(false)
    expect(fs.readFileSync(j.canonical, 'utf8')).toBe('')
  })

  it('materializeTranscript still copies the session\'s own transcript', () => {
    const j = linkCanonical()
    expect(materializeTranscript(j.canonical, root)).toBe(true)
    expect(fs.readFileSync(j.canonical, 'utf8')).toBe('{"type":"system"}\n')
  })
})

describe('session-reported paths are mapped through the jail binds only', () => {
  const binds = () => [{ guest: '/home/jailuser', host: path.join(root, SID) }]

  it('maps a path inside a bind to its host path', () => {
    expect(jailPathToHost('/home/jailuser/shots/a.png', binds())).toBe(path.join(root, SID, 'shots/a.png'))
  })

  it('denies paths outside every bind', () => {
    for (const p of ['/etc/passwd', '/home/operator/.env', '/tmp/cc-review-shots/1/a.png', '/home/jailuserX/a.png', '/']) {
      expect(jailPathToHost(p, binds())).toBeNull()
    }
  })

  it('denies `..` climbing out of a bind, relative paths and NUL bytes', () => {
    expect(jailPathToHost('/home/jailuser/../../etc/passwd', binds())).toBeNull()
    expect(jailPathToHost('home/jailuser/a.png', binds())).toBeNull()
    expect(jailPathToHost('/home/jailuser/a\0.png', binds())).toBeNull()
  })

  it('readFileContained refuses a link that leaves its root', () => {
    const j = jailHome()
    const inside = path.join(j.home, 'ok.png')
    fs.writeFileSync(inside, 'png-bytes')
    fs.symlinkSync(outside, path.join(j.home, 'escape.png'))
    expect(readFileContained(inside, j.home)?.toString()).toBe('png-bytes')
    expect(readFileContained(path.join(j.home, 'escape.png'), j.home)).toBeNull()
    expect(readFileContained(inside, j.home, { maxBytes: 3 })).toBeNull()
  })

  it('a jailed reviewer\'s screenshot list cannot name a host file', () => {
    const j = jailHome()
    fs.mkdirSync(path.join(j.home, 'shots'))
    fs.writeFileSync(path.join(j.home, 'shots', 'a.png'), 'png-bytes')
    fs.symlinkSync(outside, path.join(j.home, 'shots', 'b.png'))
    const jail = { binds: binds() }
    expect(readReviewerScreenshot('/home/jailuser/shots/a.png', jail)?.toString()).toBe('png-bytes')
    expect(readReviewerScreenshot('/home/jailuser/shots/b.png', jail)).toBeNull() // link out of the HOME
    expect(readReviewerScreenshot(outside, jail)).toBeNull() // host path, not a jail path
    expect(readReviewerScreenshot(path.join(root, SID, 'shots', 'a.png'), jail)).toBeNull() // host view of the bind
  })

  it('a jailed reviewer is told to save screenshots where they can be read', () => {
    const dir = reviewShotsDir(5, true)
    expect(dir).toBe('/home/jailuser/cc-review-shots/5')
    expect(jailPathToHost(`${dir}/a.png`, binds())).toBe(path.join(root, SID, 'cc-review-shots/5/a.png'))
    expect(reviewShotsDir(5, false)).toBe('/tmp/cc-review-shots/5')
  })

  it('only image files are ever read for screenshots (jailed or not)', () => {
    const txt = path.join(tmp, 'notes.txt')
    fs.writeFileSync(txt, 'x')
    expect(readReviewerScreenshot(txt, null)).toBeNull()
    expect(readReviewerScreenshot(outside, null)).toBeNull()
    const png = path.join(tmp, 'a.png')
    fs.writeFileSync(png, 'png-bytes')
    expect(readReviewerScreenshot(png, null)?.toString()).toBe('png-bytes')
  })

  it('isPathWithin is prefix-safe', () => {
    expect(isPathWithin('/a/b', '/a')).toBe(true)
    expect(isPathWithin('/a', '/a/')).toBe(true)
    expect(isPathWithin('/ab', '/a')).toBe(false)
    expect(isPathWithin('/a/../b', '/a')).toBe(false)
  })
})
