/**
 * obj 901973 — a reviewer may not record `pass` when it could not actually check
 * the work. Audit findings C8 / C18 (+ P2 / P3): on #901888 the reviewer got
 * "ARTIFACT.md: No such file or directory", drafted the file itself and still
 * passed; on #709939 it passed in browser mode after Playwright failed to start;
 * elsewhere test runners were missing and the reviewer passed from reading code.
 *
 * `findUnverifiableReasons` reads the reviewer's own session (tool calls, tool
 * results, findings) plus two facts the server knows (does the card need an
 * ARTIFACT.md, does it exist) and lists every reason the review could not be
 * carried out. `reconcileUnverifiablePass` turns a `pass` with any reason into
 * `blocked`. The caller parks that card in `review` (never `done`), so it can be
 * reviewed again once the artifact or tooling is there.
 *
 * Pure: no DB, no filesystem. Only a `pass` is ever changed — a `fail` stays a
 * fail and a `blocked` stays blocked.
 */
import type { SessionMessage } from '@operationkit/shared'

export type UnverifiableKind =
  | 'artifact_missing'
  | 'artifact_unreadable'
  | 'reviewer_wrote_artifact'
  | 'browser_unavailable'
  | 'tests_unavailable'
  | 'reviewer_declared'

export interface UnverifiableReason {
  kind: UnverifiableKind
  detail: string
  /**
   * obj 902428: the gap is about tests / typecheck / build ONLY (a runner that
   * could not run, or the reviewer saying so). Green required CI at the exact
   * commit the review graded can stand in for it (`applyCiTestEvidence`); it can
   * never stand in for a missing artifact or a browser that would not start.
   */
  testsOnly?: boolean
}

/** The marker line the reviewer prompt asks for when a method could not run. */
export const UNVERIFIED_MARKER = 'UNVERIFIED:'

const ARTIFACT_RE = /\bARTIFACT\.md\b/

/**
 * Does the card itself require an ARTIFACT.md? True when its brief, completion
 * goal, approved plan or acceptance criteria name the file. (Fan-out workers
 * whose graded file is `ARTIFACT-W<N>.md` do not match: the server cannot check
 * that file's existence the same way.)
 */
export function cardNeedsArtifact(card: {
  description?: string | null
  completion_goal?: string | null
  approved_plan?: string | null
  acceptance_criteria?: unknown
}): boolean {
  const criteria = typeof card.acceptance_criteria === 'string'
    ? card.acceptance_criteria
    : card.acceptance_criteria == null ? '' : JSON.stringify(card.acceptance_criteria)
  return [card.description, card.completion_goal, card.approved_plan, criteria]
    .some(t => typeof t === 'string' && ARTIFACT_RE.test(t))
}

/** A file-read failure in a tool result. */
const MISSING_FILE_RE = /no such file or directory|ENOENT|file does not exist|does not exist|not found|\b404\b/i
const ARTIFACT_MISSING_NEAR_RE = /ARTIFACT\.md[^\n]{0,60}(?:no such file or directory|ENOENT|does not exist)|(?:no such file or directory|ENOENT|file does not exist)[^\n]{0,120}ARTIFACT\.md/i

/** A read of ARTIFACT.md that came back as "missing" rather than the file. A long
 *  result is the file's content (which may itself say "not found"), so only a
 *  short result or an error that names the file counts. */
function isArtifactReadFailure(result: string): boolean {
  if (ARTIFACT_MISSING_NEAR_RE.test(result)) return true
  return result.trim().length < 300 && MISSING_FILE_RE.test(result)
}

/** Tool output that says a browser could not start or was refused. */
const BROWSER_FAILED_RE = new RegExp([
  "executable doesn't exist",
  'browserType\\.launch',
  'failed to launch',
  'failed to start (?:the )?(?:browser|chromium|playwright)',
  'browser (?:is )?not (?:installed|available)',
  'could not (?:start|launch) (?:the )?(?:browser|chromium)',
  'chromium[^\\n]{0,40}(?:not found|failed)',
  'playwright[^\\n]{0,60}(?:not found|not installed|failed|error)',
  'CC_CARD_BROWSER_REFUSED',
  'ERR_TUNNEL_CONNECTION_FAILED',
  'ERR_CONNECTION_REFUSED',
  'Target page, context or browser has been closed',
  'EACCES[^\\n]{0,80}mcp-chrome',
].join('|'), 'i')

/** Generic error text in an MCP browser tool result. */
const TOOL_ERROR_RE = /^\s*(?:###\s*)?error\b|\berror:/im

/** A shell result that says the command (or a runner it needs) is missing. */
const RUNNER_MISSING_RE = /command not found|: not found\b|cannot find module|no such file or directory|missing script|is not recognized as|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|No module named/i

/**
 * obj 902428: npx's notice that it is about to FETCH a package (#902416:
 * `npm warn exec The following package was not found and will be installed:
 * vitest@5.1.2`). It says the runner is about to be installed, not that it is
 * missing, so it is removed before RUNNER_MISSING_RE looks at the result.
 */
const NPX_FETCH_NOTICE_RE = /^.*(?:npm (?:warn|WARN) exec )?The following packages? (?:was|were) not found and will be installed:.*$|^.*Need to install the following packages?:.*$/gm

/** A test runner's own summary line: the tests ran (passed or failed). */
const TESTS_RAN_RE = /^\s*Test Files\s+\d+|^\s*Tests:?\s+\d+\s+(?:passed|failed)|^Tests:\s+.*\b\d+ total\b|=+ .*\b\d+ (?:passed|failed)\b.* in [\d.]+s/im

/** The runner could not run. A result that shows a test summary ran, whatever else it says. */
export function isRunnerMissingResult(result: string): boolean {
  const text = result.replace(NPX_FETCH_NOTICE_RE, '')
  if (TESTS_RAN_RE.test(text)) return false
  return RUNNER_MISSING_RE.test(text)
}

/** Declared gaps that name tests / typecheck / build and nothing CI cannot cover. */
const TEST_WORDS_RE = /\b(?:tests?|test suite|test runner|vitest|jest|pytest|mocha|typecheck|tsc|build|npm test)\b/i
const NOT_TEST_WORDS_RE = /\b(?:browser|playwright|chromium|screenshots?|ARTIFACT\.md|artifact|deploy(?:ed|ment)?|preview|database|migration)\b/i
function isTestsOnlyText(text: string): boolean {
  return TEST_WORDS_RE.test(text) && !NOT_TEST_WORDS_RE.test(text)
}

const RUNNERS = /^(?:vitest|jest|pytest|mocha|tsc)$/
const PKG_SCRIPTS = /^(?:test|build|typecheck|vitest|jest|tsc|playwright)$/

/** A shell command that runs tests, a typecheck or a build — judged per segment
 *  by the command word, so `grep vitest package.json` is not a test run. */
export function isTestCommand(command: string): boolean {
  for (const seg of command.split(/&&|\|\||[;|\n]/)) {
    const words = seg.trim().split(/\s+/).filter(w => w && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
    // Skip wrappers: `timeout 300 npx vitest`, `env CI=1 npm test`, `time tsc`.
    while (words.length && /^(?:timeout|env|time|nice|exec|sudo|\d+[smh]?)$/.test(words[0])) words.shift()
    let [cmd] = words
    const [, a, b] = words
    if (!cmd) continue
    cmd = cmd.replace(/^.*\//, '')
    if (RUNNERS.test(cmd)) return true
    if (cmd === 'go' && a === 'test') return true
    if (cmd === 'cargo' && a === 'test') return true
    if (cmd === 'python' || cmd === 'python3') { if (a === '-m' && b === 'pytest') return true; continue }
    if (cmd === 'npx' && a && (RUNNERS.test(a) || a === 'playwright')) return true
    if (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') {
      const script = a === 'run' ? b : a
      if (script && PKG_SCRIPTS.test(script)) return true
    }
  }
  return false
}

/** Reviewer prose admitting a method could not run. Read in the findings only. */
const DECLARED_RES: RegExp[] = [
  /\b(?:could not|couldn't|unable to|cannot|can't|failed to|was unable to)\s+(?:run|start|launch|execute|use|open)\b[^.\n]{0,60}\b(?:tests?|test suite|vitest|jest|pytest|typecheck|tsc|build|browser|playwright|chromium|screenshots?)\b/i,
  /\b(?:playwright|browser|chromium)\b[^.\n]{0,40}\b(?:failed to (?:start|launch)|did not start|didn't start|would not start|wouldn't start|could not start|unavailable|not available|not installed)\b/i,
  /\b(?:tests?|test suite|vitest|jest|pytest|test runner)\b[^.\n]{0,40}\b(?:could not run|couldn't run|did not run|not available|unavailable|not installed)\b/i,
  /\bARTIFACT\.md\b[^.\n]{0,60}\b(?:no such file|missing|does not exist|doesn't exist|not found|absent)\b/i,
]

function isBrowserTool(name: string | undefined, input: string | undefined): boolean {
  if (name && (/^mcp__playwright__/.test(name) || /^browser_/.test(name))) return true
  if ((name === 'Bash' || name === 'run_terminal_command') && input) {
    return /CC_BROWSER_LAUNCHER|\bnpx\s+playwright\b|\bplaywright\s+(?:screenshot|open|codegen)\b|\bchromium(?:-browser)?\s+--/i.test(input)
  }
  return false
}

function isShell(name: string | undefined): boolean {
  return name === 'Bash' || name === 'run_terminal_command'
}

interface ToolCall { name: string; input: string; result: string }

/** Pairs each tool call with its result (by tool_use id, else the next result). */
export function pairToolCalls(messages: SessionMessage[]): ToolCall[] {
  const calls: ToolCall[] = []
  const byId = new Map<string, ToolCall>()
  let lastOpen: ToolCall | null = null
  for (const m of messages) {
    if (m.type === 'tool' && m.toolName) {
      const call: ToolCall = { name: m.toolName, input: m.toolInput ?? '', result: m.toolResult ?? '' }
      calls.push(call)
      if (m.toolUseId) byId.set(m.toolUseId, call)
      lastOpen = call
    } else if (m.type === 'user' && m.toolResult) {
      const call = (m.toolUseId && byId.get(m.toolUseId)) || lastOpen
      if (call && !call.result) call.result = m.toolResult
      lastOpen = null
    }
  }
  return calls
}

function firstLine(s: string, max = 160): string {
  const line = s.split('\n').find(l => l.trim()) ?? ''
  return line.trim().slice(0, max)
}

export interface UnverifiableInput {
  /** The reviewer session's parsed messages (tool calls + results). */
  messages: SessionMessage[]
  /** The reviewer's `<findings>` text. */
  findings: string | null
  /** The card names ARTIFACT.md in its brief / goal / plan / criteria. */
  needsArtifact: boolean
  /** The card's own ARTIFACT.md exists on the server. */
  artifactExists: boolean
}

export function findUnverifiableReasons(input: UnverifiableInput): UnverifiableReason[] {
  const reasons: UnverifiableReason[] = []
  const calls = pairToolCalls(input.messages)
  const findings = input.findings ?? ''

  // 1. The card needs an ARTIFACT.md and there is none.
  if (input.needsArtifact && !input.artifactExists) {
    reasons.push({ kind: 'artifact_missing', detail: 'The card needs an ARTIFACT.md and the worker did not write one.' })
  }

  // 2. The reviewer tried to read the artifact and could not. Only counts when
  //    there was an artifact to read (the card needs one, or it exists): with
  //    neither, the prompt tells the reviewer to grade the branch directly.
  if (input.needsArtifact || input.artifactExists) {
    const reads = calls.filter(c => ARTIFACT_RE.test(c.input) && /^(?:Read|read_file|Bash|run_terminal_command)$/.test(c.name)
      && c.result.trim().length > 0)
    const readFails = reads.filter(c => isArtifactReadFailure(c.result))
    const readOk = reads.some(c => !isArtifactReadFailure(c.result))
    if (readFails.length > 0 && !readOk) {
      reasons.push({ kind: 'artifact_unreadable', detail: `The reviewer could not read ARTIFACT.md: ${firstLine(readFails[0].result)}` })
    }
  }

  // 3. The reviewer wrote the artifact itself. A grader that drafts the
  //    deliverable it grades has not checked anything.
  const wrote = calls.find(c =>
    (/^(?:Write|Edit|MultiEdit|NotebookEdit)$/.test(c.name) && ARTIFACT_RE.test(c.input))
    || (isShell(c.name) && (/>{1,2}\s*["']?[^\s|;&]*ARTIFACT\.md/.test(c.input) || /\btee\b[^|;&]*ARTIFACT\.md/.test(c.input)
      || (/-X\s*PUT|--request\s+PUT/i.test(c.input) && /memory\/file/.test(c.input) && ARTIFACT_RE.test(c.input)))))
  if (wrote) {
    reasons.push({ kind: 'reviewer_wrote_artifact', detail: `The reviewer wrote ARTIFACT.md itself (${wrote.name}).` })
  }

  // 4. The browser never worked: at least one browser call failed and none succeeded.
  const browserCalls = calls.filter(c => isBrowserTool(c.name, c.input))
  const browserFailed = browserCalls.filter(c => BROWSER_FAILED_RE.test(c.result)
    || (!isShell(c.name) && TOOL_ERROR_RE.test(c.result)))
  const browserOk = browserCalls.some(c => c.result.trim().length > 0 && !browserFailed.includes(c))
  if (browserFailed.length > 0 && !browserOk) {
    reasons.push({ kind: 'browser_unavailable', detail: `The browser could not run: ${firstLine(browserFailed[0].result)}` })
  }

  // 5. Test / typecheck / build commands could not run, and none did.
  const testCalls = calls.filter(c => isShell(c.name) && isTestCommand(c.input) && c.result.trim().length > 0)
  const testMissing = testCalls.filter(c => isRunnerMissingResult(c.result))
  if (testMissing.length > 0 && testMissing.length === testCalls.length) {
    const shown = testMissing[0].result.replace(NPX_FETCH_NOTICE_RE, '')
    reasons.push({ kind: 'tests_unavailable', detail: `Tests could not run: ${firstLine(shown)}`, testsOnly: true })
  }

  // 6. The reviewer said so itself: an UNVERIFIED: marker, or prose that admits it.
  // Every UNVERIFIED: line counts (one may be about tests, the next about the
  // browser); each is marked tests-only on its own words.
  const markers = findings.split('\n').filter(l => l.trim().toUpperCase().startsWith(UNVERIFIED_MARKER))
  if (markers.length > 0) {
    for (const line of markers) {
      reasons.push({ kind: 'reviewer_declared', detail: line.trim().slice(0, 200), testsOnly: isTestsOnlyText(line) })
    }
  } else {
    for (const re of DECLARED_RES) {
      const m = findings.match(re)
      if (m) {
        reasons.push({ kind: 'reviewer_declared', detail: `The reviewer wrote: "${m[0].trim().slice(0, 160)}"`, testsOnly: isTestsOnlyText(m[0]) })
        break
      }
    }
  }

  return reasons
}

/**
 * obj 902428: what the PR's CI said about the exact commit the review graded.
 * Built by `reviewer-ci-evidence.ts`; `accepted` is true only when that commit
 * is the PR head and every required check finished `success` on it.
 */
export interface CiTestEvidence {
  accepted: boolean
  /** One line, safe to store in findings: what was checked and the answer. */
  summary: string
}

/** Any reason that green CI could stand in for? (The caller reads GitHub only then.) */
export function hasTestsOnlyReason(reasons: UnverifiableReason[]): boolean {
  return reasons.some(r => r.testsOnly)
}

/**
 * Green required CI at the graded commit is test evidence: it removes the
 * tests-only reasons and nothing else. Without accepted evidence (red, pending,
 * skipped-required, another commit, unreadable) the reasons are unchanged, so
 * #901973 still blocks a pass whose tests could not run.
 */
export function applyCiTestEvidence(
  reasons: UnverifiableReason[],
  ci: CiTestEvidence | null,
): { reasons: UnverifiableReason[]; ciAccepted: CiTestEvidence | null } {
  if (!ci?.accepted || !hasTestsOnlyReason(reasons)) return { reasons, ciAccepted: null }
  return { reasons: reasons.filter(r => !r.testsOnly), ciAccepted: ci }
}

/** The note put at the top of the findings when green CI stood in for the reviewer's own test run. */
export function ciEvidenceFindingsNote(ci: CiTestEvidence, waived: UnverifiableReason[]): string {
  return [
    '> Tests could not run in the reviewer sandbox; the PR\'s required CI at the graded commit was accepted as test evidence instead:',
    `> - ${ci.summary.replace(/\n/g, ' ')}`,
    ...waived.filter(r => r.testsOnly).map(r => `> - waived ${r.kind}: ${r.detail.replace(/\n/g, ' ')}`),
  ].join('\n')
}

/**
 * A `pass` with any unverifiable reason becomes `blocked`. Any other verdict is
 * returned unchanged with no reasons, so the caller can tell "downgraded" apart.
 */
export function reconcileUnverifiablePass<V extends string | null>(
  verdict: V,
  reasons: UnverifiableReason[],
): { verdict: V | 'blocked'; blockedBy: UnverifiableReason[] } {
  if (verdict !== 'pass' || reasons.length === 0) return { verdict, blockedBy: [] }
  return { verdict: 'blocked', blockedBy: reasons }
}

/** The note put at the top of the findings when a pass is recorded as blocked. */
export function unverifiableFindingsNote(blockedBy: UnverifiableReason[]): string {
  return [
    '> Verdict recorded as BLOCKED because the reviewer wrote `pass` but could not check the work:',
    ...blockedBy.map(r => `> - ${r.kind}: ${r.detail.replace(/\n/g, ' ')}`),
    '> Review this card again once the missing artifact or tooling is available.',
  ].join('\n')
}
