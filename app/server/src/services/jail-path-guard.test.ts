/**
 * obj 902465 (port of audit #901945 / N1) — the control plane reads and
 * appends to a jailed session's transcript, and reads the reviewer's
 * screenshots, only after checking the file it actually OPENED.
 *
 * Each "refused" case below is a real jail move: the jail owns `.cc/` in its
 * HOME (where the canonical transcript link points) and every path it writes
 * into its transcript, so it can swap any of them for a link to a host file.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  JailPathError,
  appendTranscriptSync,
  preserveReviewShots,
  readReviewShotSync,
  readTranscriptFromSync,
  readTranscriptSync,
  reviewShotCandidates,
  sniffImageType,
  transcriptAllowedPaths,
} from './jail-path-guard.js'
import { cleanupJailHome, materializeTranscript } from './jail-home.js'

const SID = 'cc-4242-1700000000'
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')])
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpg-body')])

let base = ''
let jailRoot = ''
let transcripts = ''
let outside = ''
let secret = ''

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-jail-path-guard-')))
  jailRoot = path.join(base, 'jail-homes')
  transcripts = path.join(base, 'transcripts')
  outside = path.join(base, 'host')
  for (const d of [jailRoot, transcripts, outside]) fs.mkdirSync(d, { recursive: true })
  secret = path.join(outside, 'secrets-master-key')
  fs.writeFileSync(secret, 'TOP-SECRET-HOST-FILE\n')
})

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true })
})

/** What linkTranscript() builds: canonical path → the jail's own `.cc/` file. */
function seedJailedTranscript(content = '{"type":"system"}\n'): { canonical: string; jailFile: string; cc: string } {
  const cc = path.join(jailRoot, SID, '.cc')
  fs.mkdirSync(cc, { recursive: true })
  const jailFile = path.join(cc, `${SID}.jsonl`)
  fs.writeFileSync(jailFile, content)
  const canonical = path.join(transcripts, `${SID}.jsonl`)
  fs.symlinkSync(jailFile, canonical)
  return { canonical, jailFile, cc }
}

const opts = () => ({ jailHomeRoot: jailRoot })

describe('transcripts — allowed', () => {
  it('reads a plain transcript file (tmux mode / materialised)', () => {
    const p = path.join(transcripts, `${SID}.jsonl`)
    fs.writeFileSync(p, 'a\nb\n')
    expect(readTranscriptSync(p, 'utf-8', opts())).toBe('a\nb\n')
    expect(readTranscriptFromSync(p, 2, opts())).toEqual({ buf: Buffer.from('b\n'), size: 4 })
  })

  it("reads and appends through the canonical link into the session's own .cc/", () => {
    const { canonical, jailFile } = seedJailedTranscript('one\n')
    expect(readTranscriptSync(canonical, 'utf-8', opts())).toBe('one\n')
    appendTranscriptSync(canonical, 'two\n', opts())
    expect(fs.readFileSync(jailFile, 'utf8')).toBe('one\ntwo\n')
  })

  it('creates a missing transcript on append (O_EXCL, never through a link)', () => {
    const p = path.join(transcripts, `${SID}.log`)
    appendTranscriptSync(p, 'x', opts())
    expect(fs.readFileSync(p, 'utf8')).toBe('x')
  })

  it('the allowed set is the literal name in the trusted dir + that session HOME only', () => {
    expect(transcriptAllowedPaths(path.join(transcripts, `${SID}.jsonl`), opts())).toEqual({
      exact: [path.join(transcripts, `${SID}.jsonl`)],
      under: [path.join(jailRoot, SID)],
    })
    // A name that is not a session transcript gets no jail HOME at all.
    expect(transcriptAllowedPaths(path.join(transcripts, 'crontab-cache.txt'), opts()).under).toEqual([])
  })

  it('a link to a sibling folder whose name merely STARTS with the session id is refused', () => {
    const { canonical, jailFile } = seedJailedTranscript()
    const lookalike = path.join(jailRoot, `${SID}-evil`)
    fs.mkdirSync(lookalike, { recursive: true })
    fs.writeFileSync(path.join(lookalike, 'x.jsonl'), 'evil\n')
    fs.rmSync(jailFile)
    fs.symlinkSync(path.join(lookalike, 'x.jsonl'), jailFile)
    expect(() => readTranscriptSync(canonical, 'utf-8', opts())).toThrow(JailPathError)
  })
})

describe('transcripts — a link outside the jail HOME is refused', () => {
  it('jail swaps its .cc/<sid>.jsonl for a link to a host file: read refused', () => {
    const { canonical, jailFile } = seedJailedTranscript()
    fs.rmSync(jailFile)
    fs.symlinkSync(secret, jailFile)
    expect(() => readTranscriptSync(canonical, 'utf-8', opts())).toThrow(JailPathError)
    expect(() => readTranscriptFromSync(canonical, 0, opts())).toThrow(/outside the allowed location/)
  })

  it('same link: append refused and the host file is untouched', () => {
    const { canonical, jailFile } = seedJailedTranscript()
    fs.rmSync(jailFile)
    fs.symlinkSync(secret, jailFile)
    expect(() => appendTranscriptSync(canonical, 'PWNED\n', { ...opts(), chmod: 0o666 })).toThrow(JailPathError)
    expect(fs.readFileSync(secret, 'utf8')).toBe('TOP-SECRET-HOST-FILE\n')
    expect(fs.statSync(secret).mode & 0o777).not.toBe(0o666)
  })

  it('jail swaps the whole .cc/ folder for a link to a host folder: refused', () => {
    const { canonical, cc } = seedJailedTranscript()
    fs.writeFileSync(path.join(outside, `${SID}.jsonl`), 'host copy\n')
    fs.rmSync(cc, { recursive: true })
    fs.symlinkSync(outside, cc)
    expect(() => readTranscriptSync(canonical, 'utf-8', opts())).toThrow(JailPathError)
  })

  it('a link to ANOTHER session .cc/ is refused (only its own HOME)', () => {
    const { canonical, jailFile } = seedJailedTranscript()
    const otherCc = path.join(jailRoot, 'cc-9999-1', '.cc')
    fs.mkdirSync(otherCc, { recursive: true })
    fs.writeFileSync(path.join(otherCc, `${SID}.jsonl`), 'other session\n')
    fs.rmSync(jailFile)
    fs.symlinkSync(path.join(otherCc, `${SID}.jsonl`), jailFile)
    expect(() => readTranscriptSync(canonical, 'utf-8', opts())).toThrow(JailPathError)
  })

  it('a hard link (a second name for some file) is refused', () => {
    const { canonical, jailFile } = seedJailedTranscript()
    fs.rmSync(jailFile)
    const victim = path.join(jailRoot, SID, 'victim')
    fs.writeFileSync(victim, 'linked\n')
    fs.linkSync(victim, jailFile)
    expect(() => readTranscriptSync(canonical, 'utf-8', opts())).toThrow(/hard link/)
  })

  it('a FIFO never hangs the reader: refused at once (O_NONBLOCK)', () => {
    const { canonical, jailFile } = seedJailedTranscript()
    fs.rmSync(jailFile)
    execFileSync('mkfifo', [jailFile])
    const t0 = Date.now()
    expect(() => readTranscriptSync(canonical, 'utf-8', opts())).toThrow(/not a regular file/)
    expect(() => appendTranscriptSync(canonical, 'x', opts())).toThrow()
    expect(Date.now() - t0).toBeLessThan(2000)
  })

  it('append to a DANGLING link never creates its target', () => {
    const { canonical, jailFile } = seedJailedTranscript()
    const planted = path.join(outside, 'cron.d-evil')
    fs.rmSync(jailFile)
    fs.symlinkSync(planted, jailFile)
    expect(() => appendTranscriptSync(canonical, '* * * * * root sh\n', opts())).toThrow()
    expect(fs.existsSync(planted)).toBe(false)
  })

  it('materializeTranscript drops an escaping link instead of copying the host file', () => {
    const { canonical, jailFile } = seedJailedTranscript()
    fs.rmSync(jailFile)
    fs.symlinkSync(secret, jailFile)
    expect(materializeTranscript(canonical, jailRoot)).toBe(false)
    expect(fs.existsSync(canonical)).toBe(false)
    expect(fs.readFileSync(secret, 'utf8')).toBe('TOP-SECRET-HOST-FILE\n')
  })

  it('materializeTranscript still copies an honest jailed transcript', () => {
    const { canonical } = seedJailedTranscript('honest\n')
    expect(materializeTranscript(canonical, jailRoot)).toBe(true)
    expect(fs.lstatSync(canonical).isSymbolicLink()).toBe(false)
    expect(fs.readFileSync(canonical, 'utf8')).toBe('honest\n')
  })
})

describe('reviewer screenshots — confined to cc-review-shots/<id>, images only', () => {
  const OBJ = 4242
  const RSID = 'cc-4242-review-1'
  let hostShots = ''
  const shotOpts = () => ({ objectiveId: OBJ, reviewerSessionId: RSID, jailHomeRoot: jailRoot, hostShotsDir: hostShots })

  beforeEach(() => {
    hostShots = path.join(base, 'cc-review-shots')
    fs.mkdirSync(path.join(hostShots, String(OBJ)), { recursive: true })
  })

  function jailShotDir(): string {
    const d = path.join(jailRoot, RSID, 'cc-review-shots', String(OBJ))
    fs.mkdirSync(d, { recursive: true })
    return d
  }

  it('magic bytes, not the extension, decide the type', () => {
    expect(sniffImageType(PNG)).toBe('image/png')
    expect(sniffImageType(JPG)).toBe('image/jpeg')
    expect(sniffImageType(Buffer.from('TOP-SECRET'))).toBeNull()
  })

  it('reads a real PNG from the tmux folder and a JPEG from the jailed reviewer HOME', () => {
    fs.writeFileSync(path.join(hostShots, String(OBJ), 'a.png'), PNG)
    fs.writeFileSync(path.join(jailShotDir(), 'b.jpg'), JPG)
    expect(readReviewShotSync(path.join(hostShots, String(OBJ), 'a.png'), shotOpts()).contentType).toBe('image/png')
    const j = readReviewShotSync(`/home/jailuser/cc-review-shots/${OBJ}/b.jpg`, shotOpts())
    expect(j.contentType).toBe('image/jpeg')
    expect(j.bytes.equals(JPG)).toBe(true)
    expect(readReviewShotSync(`~/cc-review-shots/${OBJ}/b.jpg`, shotOpts()).contentType).toBe('image/jpeg')
  })

  it('refuses any path outside cc-review-shots/<id>/ (host files, traversal, other cards)', () => {
    for (const p of [
      secret,
      '/etc/passwd',
      `/home/jailuser/cc-review-shots/${OBJ}/../../.cc/x.png`,
      `/home/jailuser/cc-review-shots/9999/x.png`,
      `${hostShots}/${OBJ}/sub/x.png`,
      'relative.png',
    ]) {
      expect(() => readReviewShotSync(p, shotOpts()), p).toThrow(JailPathError)
    }
    expect(reviewShotCandidates(`/home/jailuser/cc-review-shots/${OBJ}/x.png`, { objectiveId: OBJ })).toEqual({
      refused: 'jail path but no reviewer session to map it through',
    })
  })

  it('a screenshot that is a symlink to a host file outside the jail HOME is refused', () => {
    const fakePng = path.join(outside, 'secret.png')
    fs.writeFileSync(fakePng, PNG) // even a REAL png outside the folder must not be read
    fs.symlinkSync(fakePng, path.join(jailShotDir(), 'evil.png'))
    fs.symlinkSync(secret, path.join(hostShots, String(OBJ), 'evil2.png'))
    expect(() => readReviewShotSync(`/home/jailuser/cc-review-shots/${OBJ}/evil.png`, shotOpts())).toThrow(/outside the allowed location/)
    expect(() => readReviewShotSync(path.join(hostShots, String(OBJ), 'evil2.png'), shotOpts())).toThrow(JailPathError)
  })

  it('a link swapping the shots FOLDER itself is refused', () => {
    const d = jailShotDir()
    fs.rmSync(d, { recursive: true })
    fs.writeFileSync(path.join(outside, 'x.png'), PNG)
    fs.symlinkSync(outside, d)
    expect(() => readReviewShotSync(`/home/jailuser/cc-review-shots/${OBJ}/x.png`, shotOpts())).toThrow(JailPathError)
  })

  it('a non-image with an image name is refused (no host file reaches the public bucket)', () => {
    fs.writeFileSync(path.join(jailShotDir(), 'creds.png'), 'AWS_SECRET_ACCESS_KEY=abc\n')
    expect(() => readReviewShotSync(`/home/jailuser/cc-review-shots/${OBJ}/creds.png`, shotOpts())).toThrow(/not a PNG or JPEG/)
  })

  it('cleanupJailHome keeps a checked copy, so the review poll can still read it after the HOME is gone', () => {
    fs.writeFileSync(path.join(jailShotDir(), 'ok.png'), PNG)
    fs.symlinkSync(secret, path.join(jailShotDir(), 'evil.png'))
    fs.writeFileSync(path.join(jailShotDir(), 'text.png'), 'not an image')
    expect(cleanupJailHome(RSID, { root: jailRoot })).toBe(true)
    expect(fs.existsSync(path.join(jailRoot, RSID))).toBe(false)
    const kept = readReviewShotSync(`/home/jailuser/cc-review-shots/${OBJ}/ok.png`, shotOpts())
    expect(kept.bytes.equals(PNG)).toBe(true)
    expect(fs.readdirSync(path.join(jailRoot, `${RSID}.review-shots`, String(OBJ)))).toEqual(['ok.png'])
    expect(preserveReviewShots(RSID, jailRoot)).toBe(0) // idempotent: HOME gone, nothing more to keep
  })
})
