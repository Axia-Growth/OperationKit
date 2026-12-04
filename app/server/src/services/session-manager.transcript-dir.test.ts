/**
 * CodeQL js/shell-command-injection-from-environment (public sync PR 159,
 * session-manager.ts:108): ensureUser used to run
 * `mkdir -p ${TRANSCRIPT_DIR} && chmod -R a+rw ${TRANSCRIPT_DIR}` through a
 * shell, so a TRANSCRIPT_DIR with `;`, `$( )` or backticks ran commands.
 * prepareTranscriptDir passes the path as one argv entry instead.
 */
import { describe, it, expect, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { prepareTranscriptDir } from './session-manager.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-transcript-dir-'))
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }))

describe('prepareTranscriptDir', () => {
  it('creates the folder and makes it a+rw, like the old mkdir -p && chmod -R a+rw', () => {
    const dir = path.join(ROOT, 'plain', 'transcripts')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'a.jsonl'), '{}')
    fs.chmodSync(path.join(dir, 'a.jsonl'), 0o600)
    prepareTranscriptDir(dir)
    expect(fs.statSync(dir).isDirectory()).toBe(true)
    expect(fs.statSync(path.join(dir, 'a.jsonl')).mode & 0o666).toBe(0o666)
  })

  it('never hands the path to a shell: metacharacters stay part of the folder name', () => {
    const dir = path.join(ROOT, 'x; touch pwned1 && echo $(touch pwned2) `touch pwned3`')
    const cwd = process.cwd()
    process.chdir(ROOT)
    try {
      prepareTranscriptDir(dir)
    } finally {
      process.chdir(cwd)
    }
    expect(fs.statSync(dir).isDirectory()).toBe(true)
    for (const marker of ['pwned1', 'pwned2', 'pwned3']) {
      expect(fs.existsSync(path.join(ROOT, marker)), marker).toBe(false)
    }
  })

  it('runs chmod with an argument array, the path as ONE entry after --', () => {
    const calls: Array<[string, string[]]> = []
    const dir = path.join(ROOT, 'argv "quoted" $HOME')
    prepareTranscriptDir(dir, (file, args) => { calls.push([file, args]) })
    expect(calls).toEqual([['chmod', ['-R', 'a+rw', '--', dir]]])
  })

  it('a failing chmod still throws, as the && chain did', () => {
    expect(() => prepareTranscriptDir(path.join(ROOT, 'fails'), () => { throw new Error('chmod: Operation not permitted') })).toThrow(/Operation not permitted/)
  })
})
