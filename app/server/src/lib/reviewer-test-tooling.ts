/**
 * obj 902428 — the AI reviewer gets the repo's LOCKED test tooling before it grades.
 *
 * #902416: the reviewer's sandbox had no node_modules, so `npx vitest` fetched a
 * floating vitest@5.1.2 (the lockfile pins 5.1.0), the run failed, and #901973
 * recorded the pass as blocked. Now every reviewer spawn:
 *
 *   1. gets `reviewer-test-tooling.sh` copied next to its wrapper and exported as
 *      `$CC_REVIEWER_TEST_TOOLING` (`installReviewerTestTooling`, from spawnInTmux);
 *   2. in jail mode with a PR, gets a shallow clone of the PR branch in its own
 *      per-session HOME with the locked runners already installed, BEFORE the
 *      model starts, exported as `$CC_REVIEW_CHECKOUT` (`reviewerTestToolingPreStep`).
 *      Its workdir is never written: that can be a live project checkout. tmux
 *      mode skips the clone (its HOME is a seat home shared across sessions);
 *   3. is told by its prompt to grade and test in `$CC_REVIEW_CHECKOUT`, or else
 *      to run the installer in the checkout it grades, right after it syncs to
 *      the PR head and before any test (`reviewerTestToolingPromptLines`).
 *
 * The script installs from the lockfile (npm ci / pnpm --frozen-lockfile / yarn
 * --frozen-lockfile), is idempotent, and never touches a symlinked node_modules.
 * Off switch: env `CC_REVIEWER_TEST_TOOLING_ENABLED=0` or
 * `settings.reviewer_test_tooling_enabled='0'` (read at spawn).
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

export const REVIEWER_TEST_TOOLING_ENV = 'CC_REVIEWER_TEST_TOOLING'

/** Wall-clock cap (seconds) for the pre-start install in the wrapper. */
export const REVIEWER_TEST_TOOLING_PRESTEP_SECONDS = 900

export function reviewerTestToolingScriptPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'reviewer-test-tooling.sh')
}

/** On unless env or the settings row says '0'. `readSetting` failing = on. */
export function reviewerTestToolingEnabled(
  env: NodeJS.ProcessEnv = process.env,
  readSetting?: () => string | undefined,
): boolean {
  if (env.CC_REVIEWER_TEST_TOOLING_ENABLED === '0') return false
  try {
    if (readSetting?.() === '0') return false
  } catch { /* unreadable setting = default on */ }
  return true
}

/**
 * Copy the installer to `hostPath` (mode 0644: it holds no secret). Returns false
 * when the source cannot be read or the copy fails — the reviewer then simply
 * runs without it, exactly as before.
 */
export function installReviewerTestTooling(hostPath: string): boolean {
  try {
    fs.copyFileSync(reviewerTestToolingScriptPath(), hostPath)
    fs.chmodSync(hostPath, 0o644)
    return true
  } catch (err) {
    console.warn(`[reviewer-test-tooling] could not install ${hostPath}:`, (err as Error).message)
    return false
  }
}

/** Repo + branch of the PR under review, when both are shell-safe. */
export interface ReviewCheckoutTarget {
  repo: string
  branch: string
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const BRANCH_RE = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/

/** `owner/repo` + branch, or null when either is missing or could break out of a shell word. */
export function reviewCheckoutTarget(repo: string | null | undefined, branch: string | null | undefined): ReviewCheckoutTarget | null {
  const r = (repo ?? '').trim()
  const b = (branch ?? '').trim()
  if (!REPO_RE.test(r) || r.includes('..')) return null
  if (!BRANCH_RE.test(b) || b.includes('..') || b.endsWith('/') || b.endsWith('.lock')) return null
  return { repo: r, branch: b }
}

/**
 * Wrapper lines that run BEFORE the model starts (jail mode only — the
 * checkout lives in the per-session jail HOME, never in a live project
 * checkout). With a PR: shallow-clone its branch into `checkoutGuest` (git
 * reaches GitHub through the session's broker relay), install the locked
 * runners there, and export `CC_REVIEW_CHECKOUT` so the reviewer grades in a
 * tree that is ready to test. Never fails the spawn: a clone or install that
 * fails or times out is logged and the reviewer starts anyway.
 */
export function reviewerTestToolingPreStep(opts: {
  scriptGuest: string
  logGuest: string
  checkoutGuest: string
  target: ReviewCheckoutTarget | null
}): string {
  const { target } = opts
  if (!target) return ''
  const s = JSON.stringify(opts.scriptGuest)
  const l = JSON.stringify(opts.logGuest)
  const d = JSON.stringify(opts.checkoutGuest)
  const url = JSON.stringify(`https://github.com/${target.repo}.git`)
  const br = JSON.stringify(target.branch)
  const t = REVIEWER_TEST_TOOLING_PRESTEP_SECONDS
  return `
# obj 902428: a checkout of the PR with the repo's LOCKED test runners installed,
# ready before the reviewer grades (no floating \`npx vitest\` fetch).
if [ -f ${s} ]; then
  __cc_to() { if command -v timeout >/dev/null 2>&1; then timeout "$@"; else shift; "$@"; fi; }
  echo "[wrapper] reviewer test tooling: cloning ${target.repo}@${target.branch}" >> ${l}
  rm -rf ${d} 2>/dev/null
  if __cc_to 300 git clone -q --depth 1 --branch ${br} ${url} ${d} >> ${l} 2>&1; then
    __cc_to ${t} bash ${s} ${d} >> ${l} 2>&1
    echo "[wrapper] reviewer test tooling: exit $? (checkout at ${opts.checkoutGuest} = $(git -C ${d} rev-parse HEAD 2>/dev/null))" >> ${l}
    export CC_REVIEW_CHECKOUT=${d}
  else
    echo "[wrapper] reviewer test tooling: clone failed; the reviewer installs in its own checkout" >> ${l}
  fi
  unset -f __cc_to
fi`
}

/** The reviewer prompt's instructions for the installer (only when it is installed). */
export function reviewerTestToolingPromptLines(): string[] {
  return [
    '## Test tooling: install the repo\'s locked runners BEFORE you run any test',
    `If \`$CC_REVIEW_CHECKOUT\` is set, it is a fresh clone of this PR's branch with the repo's locked test runners ALREADY installed: grade and run tests there (check \`git -C "$CC_REVIEW_CHECKOUT" rev-parse HEAD\` against the PR head; \`git -C "$CC_REVIEW_CHECKOUT" fetch\` + checkout if the head moved, then re-run the installer below).`,
    `Otherwise, right after you sync to the PR head, and before any test / typecheck / build command, run \`bash "$${REVIEWER_TEST_TOOLING_ENV}" <the repo checkout you grade>\`. It installs the repo's test and typecheck runners at the versions its lockfile pins (npm ci / pnpm / yarn frozen lockfile) and prints each runner's installed and locked version.`,
    'Then run tests from the package folder with the repo\'s own scripts (`npm test`, `npm run typecheck`, `npm test --workspace=server`) or `npx --no-install vitest run <file>`. NEVER a bare `npx vitest` / `npx jest` in a folder without node_modules: npx then fetches whatever version the registry has, not the locked one (#902416 got vitest@5.1.2 while the lockfile pins 5.1.0).',
    'If tests still cannot run here, say so with an `UNVERIFIED:` line naming the exact error. The server then reads the PR\'s required CI at the exact commit you graded: when every required check finished green on that commit, it is accepted as the test evidence and your pass stands; red, pending, skipped, or CI for another commit keeps the review blocked.',
  ]
}
