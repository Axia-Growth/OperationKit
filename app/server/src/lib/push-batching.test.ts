import { describe, it, expect } from 'vitest'
import {
  countGitPushes,
  countPushesInTranscript,
  pushBatchNote,
  PUSH_BATCHING_RULES,
  PUSH_ONCE_FIX_LINE,
} from './push-batching.js'

function bash(command: string): string {
  return JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command } }] } })
}

describe('countGitPushes', () => {
  it('counts real pushes', () => {
    expect(countGitPushes('git push -u origin cc/obj-1-x')).toBe(1)
    expect(countGitPushes('git add -A && git commit -m "wip" && git push')).toBe(1)
    expect(countGitPushes('git -C /tmp/cc-worktree-1 push origin HEAD')).toBe(1)
    expect(countGitPushes('git push; sleep 1; git push --force-with-lease')).toBe(2)
    expect(countGitPushes('env -u GH_TOKEN git push 2>&1 | tail -3')).toBe(1)
  })

  it('ignores commands that only mention push', () => {
    expect(countGitPushes('git status --porcelain')).toBe(0)
    expect(countGitPushes('git commit -m "remember to git push later"')).toBe(0)
    expect(countGitPushes("echo 'git push'")).toBe(0)
    expect(countGitPushes('git push-hook-thing')).toBe(0)
    expect(countGitPushes('grep -n "git push" prompt-builder.ts')).toBe(0)
    expect(countGitPushes('')).toBe(0)
  })

  it('ignores git push written into a file via heredoc', () => {
    const cmd = "cat > deploy.sh <<'EOF'\ngit push origin main\nEOF\nchmod +x deploy.sh"
    expect(countGitPushes(cmd)).toBe(0)
  })
})

describe('countPushesInTranscript + pushBatchNote', () => {
  it('counts Bash tool_use pushes across a stream-json transcript', () => {
    const transcript = [
      JSON.stringify({ type: 'system', subtype: 'init' }),
      bash('git commit -m one'),
      bash('git push -u origin cc/obj-1-x'),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'git push ok' }] } }),
      bash('git commit -m two && git push'),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'I will git push now' }] } }),
      'not json',
    ].join('\n')
    expect(countPushesInTranscript(transcript)).toBe(2)
  })

  it('notes only when a session pushed more than once', () => {
    expect(pushBatchNote(0)).toBeNull()
    expect(pushBatchNote(1)).toBeNull()
    expect(pushBatchNote(3)).toContain('3 times')
  })

  it('is worded as a note for the worker, never an alarm for a person (obj 902431)', () => {
    const text = pushBatchNote(2)!
    expect(text).toMatch(/^Note for the worker/)
    expect(text).toContain('no action needed from a person')
    expect(text).toContain('push once at the end of the session')
    expect(text).not.toMatch(/⚠️|error|needs you/i)
  })
})

describe('rule text', () => {
  it('keeps the final push (required checks must run on the merged head)', () => {
    const text = PUSH_BATCHING_RULES.join('\n')
    expect(text).toContain('Commit locally as often as you need; push once, at the end of the session.')
    expect(text).toContain('Do NOT `git push` after each commit.')
    expect(text).toContain('Do not skip the final push')
    expect(PUSH_ONCE_FIX_LINE).toContain('push ONCE')
  })
})
