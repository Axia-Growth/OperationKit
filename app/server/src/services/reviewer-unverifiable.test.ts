/**
 * obj 901973 — unit tests for the "pass that could not be checked" detector.
 * Pure: no DB, no filesystem.
 */
import { describe, it, expect } from 'vitest'
import type { SessionMessage } from '@operationkit/shared'
import {
  cardNeedsArtifact,
  findUnverifiableReasons,
  isTestCommand,
  reconcileUnverifiablePass,
  unverifiableFindingsNote,
  type UnverifiableInput,
} from './reviewer-unverifiable.js'

const T = '2026-12-02T00:00:00Z'
let seq = 0
/** One tool call and its result, in the shape getSessionOutput returns. */
function call(toolName: string, toolInput: string, result: string): SessionMessage[] {
  const id = `toolu_${++seq}`
  return [
    { type: 'tool', toolName, toolInput, toolUseId: id, timestamp: T },
    { type: 'user', toolResult: result, toolUseId: id, timestamp: T },
  ]
}

function input(over: Partial<UnverifiableInput> = {}): UnverifiableInput {
  return { messages: [], findings: '- [PASS] c1: vitest output 12 passed', needsArtifact: false, artifactExists: false, ...over }
}

const kinds = (i: UnverifiableInput) => findUnverifiableReasons(i).map(r => r.kind)

describe('cardNeedsArtifact', () => {
  it('is true when the brief, goal, plan or criteria name ARTIFACT.md', () => {
    expect(cardNeedsArtifact({ description: 'Write the report to ARTIFACT.md' })).toBe(true)
    expect(cardNeedsArtifact({ completion_goal: 'ARTIFACT.md lists every PR' })).toBe(true)
    expect(cardNeedsArtifact({ approved_plan: '3. fill ARTIFACT.md' })).toBe(true)
    expect(cardNeedsArtifact({ acceptance_criteria: '[{"id":"a","criterion":"ARTIFACT.md has the table"}]' })).toBe(true)
    expect(cardNeedsArtifact({ acceptance_criteria: [{ id: 'a', criterion: 'ARTIFACT.md has the table' }] })).toBe(true)
  })
  it('is false when nothing names it', () => {
    expect(cardNeedsArtifact({ description: 'Fix the button', completion_goal: null, acceptance_criteria: null })).toBe(false)
    expect(cardNeedsArtifact({ description: 'write ARTIFACT-W2.md in the parent folder' })).toBe(false)
  })
})

describe('isTestCommand', () => {
  it('spots test, typecheck and build runs', () => {
    for (const c of [
      'npx vitest run src/a.test.ts', 'cd app/server && npm test', 'npm run typecheck', 'pnpm build',
      'timeout 300 npx vitest run', 'CI=1 npx tsc --noEmit -p .', 'python3 -m pytest -q', 'go test ./...',
      'yarn test', './node_modules/.bin/vitest run',
    ]) expect(isTestCommand(c), c).toBe(true)
  })
  it('ignores commands that only mention a runner', () => {
    for (const c of ['grep -rn vitest package.json', 'cat tsconfig.json', 'git log --oneline', 'ls node_modules/.bin'])
      expect(isTestCommand(c), c).toBe(false)
  })
})

describe('findUnverifiableReasons', () => {
  it('a normal pass has no reasons', () => {
    const messages = [
      ...call('Bash', 'cd app/server && npx vitest run', ' Test Files  3 passed (3)\n Tests  41 passed (41)'),
      ...call('mcp__playwright__browser_navigate', 'http://localhost:5173', '### Page state\n- Page URL: http://localhost:5173/'),
      ...call('Read', '/m/901/ARTIFACT.md', '# Artifact\nShipped PR #12. Tests pass.'),
    ]
    expect(kinds(input({ messages, needsArtifact: true, artifactExists: true }))).toEqual([])
  })

  it('card needs ARTIFACT.md and there is none → artifact_missing', () => {
    expect(kinds(input({ needsArtifact: true, artifactExists: false }))).toContain('artifact_missing')
  })

  it('no artifact needed and none exists → nothing about the artifact', () => {
    const messages = call('Bash', 'cat /m/1/ARTIFACT.md', 'cat: /m/1/ARTIFACT.md: No such file or directory')
    expect(kinds(input({ messages, needsArtifact: false, artifactExists: false }))).toEqual([])
  })

  it('#901888: the reviewer got "No such file or directory" on an artifact that exists → artifact_unreadable', () => {
    const messages = call('Bash', 'cat /home/operator/ai-workspace/objective-memory/901888/ARTIFACT.md',
      'cat: /home/operator/ai-workspace/objective-memory/901888/ARTIFACT.md: No such file or directory')
    expect(kinds(input({ messages, artifactExists: true }))).toEqual(['artifact_unreadable'])
  })

  it('a failed read followed by a good read is fine', () => {
    const messages = [
      ...call('Read', '/wrong/ARTIFACT.md', 'File does not exist.'),
      ...call('Read', '/m/1/ARTIFACT.md', '# Artifact\nPR #4 merged-ready.'),
    ]
    expect(kinds(input({ messages, artifactExists: true }))).toEqual([])
  })

  it('an artifact whose own text says "not found" is not a failed read', () => {
    const body = `# Artifact\n${'The 404 page now says "not found" correctly. '.repeat(10)}`
    const messages = call('Read', '/m/1/ARTIFACT.md', body)
    expect(kinds(input({ messages, artifactExists: true }))).toEqual([])
  })

  it('the reviewer wrote ARTIFACT.md itself → reviewer_wrote_artifact', () => {
    expect(kinds(input({ messages: call('Write', '/m/1/ARTIFACT.md', 'File created') }))).toContain('reviewer_wrote_artifact')
    expect(kinds(input({ messages: call('Bash', "cat > /m/1/ARTIFACT.md <<'EOF'", '') }))).toContain('reviewer_wrote_artifact')
    expect(kinds(input({ messages: call('Bash', 'curl -s -X PUT "$M/memory/file" -d \'{"path":"ARTIFACT.md"}\'', '{"ok":true}') })))
      .toContain('reviewer_wrote_artifact')
  })

  it('#709939: Playwright failed to start and no browser call worked → browser_unavailable', () => {
    const messages = [
      ...call('mcp__playwright__browser_navigate', 'https://example.test',
        "### Error\nError: browserType.launch: Executable doesn't exist at /ms-playwright/chromium-1187/chrome-linux/chrome"),
      ...call('Bash', 'node "$CC_BROWSER_LAUNCHER" check', 'Error: failed to launch chromium: sandbox refused'),
    ]
    expect(kinds(input({ messages }))).toEqual(['browser_unavailable'])
  })

  it('a browser error followed by a working navigation is fine', () => {
    const messages = [
      ...call('mcp__playwright__browser_navigate', 'https://x.test', '### Error\nError: net::ERR_CONNECTION_REFUSED'),
      ...call('mcp__playwright__browser_navigate', 'http://localhost:5173', '### Page state\n- Page URL: http://localhost:5173/'),
    ]
    expect(kinds(input({ messages }))).toEqual([])
  })

  it('test runners could not run and none did → tests_unavailable', () => {
    const messages = [
      ...call('Bash', 'cd app/server && npx vitest run', 'sh: 1: vitest: not found'),
      ...call('Bash', 'npm test', 'npm ERR! Missing script: "test"'),
    ]
    expect(kinds(input({ messages }))).toEqual(['tests_unavailable'])
  })

  it('one missing runner and one that ran is fine', () => {
    const messages = [
      ...call('Bash', 'pytest -q', 'bash: pytest: command not found'),
      ...call('Bash', 'python3 -m pytest -q', '12 passed in 0.4s'),
    ]
    expect(kinds(input({ messages }))).toEqual([])
  })

  it('the reviewer declares it: UNVERIFIED: line or plain words', () => {
    expect(findUnverifiableReasons(input({ findings: 'UNVERIFIED: browser — chromium would not start\n- [PASS] c1: read code' })))
      .toEqual([{ kind: 'reviewer_declared', detail: 'UNVERIFIED: browser — chromium would not start' }])
    expect(kinds(input({ findings: '- [PASS] c1: Could not run the tests (no node_modules), but the code looks right.' })))
      .toEqual(['reviewer_declared'])
    expect(kinds(input({ findings: '- [PASS] ui: Playwright failed to start; verified by reading the JSX.' })))
      .toEqual(['reviewer_declared'])
    expect(kinds(input({ findings: '- [PASS] a: ARTIFACT.md: No such file or directory, so I drafted one.' })))
      .toEqual(['reviewer_declared'])
  })

  it('plain pass findings are not read as a declaration', () => {
    expect(kinds(input({ findings: '- [PASS] c1: `npx vitest run` → 41 passed\n- [PASS] ui: screenshot /tmp/a.png shows the badge' })))
      .toEqual([])
  })
})

describe('reconcileUnverifiablePass', () => {
  const reasons = [{ kind: 'browser_unavailable' as const, detail: 'chromium would not start' }]
  it('turns a pass with reasons into blocked', () => {
    expect(reconcileUnverifiablePass('pass', reasons)).toEqual({ verdict: 'blocked', blockedBy: reasons })
  })
  it('leaves a pass with no reasons alone', () => {
    expect(reconcileUnverifiablePass('pass', [])).toEqual({ verdict: 'pass', blockedBy: [] })
  })
  it('never changes fail, blocked or no verdict', () => {
    expect(reconcileUnverifiablePass('fail', reasons)).toEqual({ verdict: 'fail', blockedBy: [] })
    expect(reconcileUnverifiablePass('blocked', reasons)).toEqual({ verdict: 'blocked', blockedBy: [] })
    expect(reconcileUnverifiablePass(null, reasons)).toEqual({ verdict: null, blockedBy: [] })
  })
  it('the findings note names each reason', () => {
    const note = unverifiableFindingsNote(reasons)
    expect(note).toContain('BLOCKED')
    expect(note).toContain('browser_unavailable: chromium would not start')
  })
})
