/**
 * obj 902428 — the reviewer's lockfile installer.
 *
 * The real `reviewer-test-tooling.sh` runs real `npm ci` against a fixture repo
 * whose lockfile pins a local `vitest` package (a `file:` dependency, so the test
 * needs no network): after it runs, the locked runner is in node_modules/.bin
 * and `npx --no-install vitest` resolves to it — never a registry fetch.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  REVIEWER_TEST_TOOLING_ENV,
  installReviewerTestTooling,
  reviewCheckoutTarget,
  reviewerTestToolingEnabled,
  reviewerTestToolingPreStep,
  reviewerTestToolingPromptLines,
  reviewerTestToolingScriptPath,
} from './reviewer-test-tooling.js'

let tmp = ''
beforeEach(() => {
  // Under HOME, not os.tmpdir(): a jail's /tmp is noexec, and npm links bins.
  const base = fs.existsSync(os.homedir()) ? os.homedir() : os.tmpdir()
  tmp = fs.mkdtempSync(path.join(base, '.cc-tooling-test-'))
})
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }) })

/** A repo with app/package.json + app/package-lock.json pinning a local vitest 5.1.0. */
function fixtureRepo(): string {
  const repo = path.join(tmp, 'repo')
  const app = path.join(repo, 'app')
  const tool = path.join(app, 'tools', 'fake-vitest')
  fs.mkdirSync(path.join(tool, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(tool, 'package.json'), JSON.stringify({ name: 'vitest', version: '5.1.0', bin: { vitest: 'bin/vitest.js' } }))
  fs.writeFileSync(path.join(tool, 'bin', 'vitest.js'), '#!/usr/bin/env node\nconsole.log("vitest/5.1.0 (locked fixture)")\n', { mode: 0o755 })
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'fixture', private: true, devDependencies: { vitest: 'file:./tools/fake-vitest' } }))
  fs.writeFileSync(path.join(app, 'package-lock.json'), JSON.stringify({
    name: 'fixture', lockfileVersion: 3, requires: true,
    packages: {
      '': { name: 'fixture', devDependencies: { vitest: 'file:./tools/fake-vitest' } },
      'node_modules/vitest': { resolved: 'tools/fake-vitest', link: true },
      'tools/fake-vitest': { name: 'vitest', version: '5.1.0', dev: true, bin: { vitest: 'bin/vitest.js' } },
    },
  }, null, 2))
  // A lockfile with no package.json beside it (this repo's root has one) is skipped.
  fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}')
  return repo
}

function runScript(dir: string): string {
  return execFileSync('bash', [reviewerTestToolingScriptPath(), dir], {
    encoding: 'utf8',
    env: { ...process.env, npm_config_offline: 'true', npm_config_update_notifier: 'false' },
    timeout: 120_000,
  })
}

describe('reviewer-test-tooling.sh (real npm, offline fixture)', () => {
  it('installs the lockfile-pinned runner before any test runs; npx --no-install then resolves the locked one', () => {
    const repo = fixtureRepo()
    const app = path.join(repo, 'app')
    expect(fs.existsSync(path.join(app, 'node_modules'))).toBe(false)

    const out = runScript(repo)
    expect(out).toContain('./app: installing from package-lock.json')
    expect(out).toContain('./app: vitest 5.1.0 (lockfile pins 5.1.0)')
    expect(out).not.toContain('MISMATCH')
    expect(fs.existsSync(path.join(app, 'node_modules', '.bin', 'vitest'))).toBe(true)

    const ran = execFileSync('npx', ['--no-install', 'vitest'], { cwd: app, encoding: 'utf8', env: { ...process.env, npm_config_offline: 'true' } })
    expect(ran.trim()).toBe('vitest/5.1.0 (locked fixture)')
  }, 150_000)

  it('is idempotent: a second run leaves an install made after the lockfile alone', () => {
    const repo = fixtureRepo()
    runScript(repo)
    const out = runScript(repo)
    expect(out).toContain('./app: already installed from package-lock.json')
    expect(out).not.toContain('installing from')
  }, 150_000)

  it('never touches a symlinked (shared) node_modules', () => {
    const repo = fixtureRepo()
    const shared = path.join(tmp, 'shared-node-modules')
    fs.mkdirSync(shared)
    fs.symlinkSync(shared, path.join(repo, 'app', 'node_modules'))
    const out = runScript(repo)
    expect(out).toContain('./app: node_modules is a symlink (a shared install), left alone')
    expect(fs.readdirSync(shared)).toEqual([])
  })

  it('a folder with no JavaScript lockfile installs nothing and exits 0', () => {
    fs.mkdirSync(path.join(tmp, 'py'))
    expect(runScript(path.join(tmp, 'py'))).toContain('no JavaScript lockfile beside a package.json')
  })
})

describe('reviewCheckoutTarget', () => {
  it('takes owner/repo + a plain branch', () => {
    expect(reviewCheckoutTarget('acme-co/widget-app', 'cc/obj-902428-reviewer-sandbox'))
      .toEqual({ repo: 'acme-co/widget-app', branch: 'cc/obj-902428-reviewer-sandbox' })
  })
  it('refuses anything that is missing or could leave a shell word', () => {
    for (const [repo, branch] of [
      [null, 'main'], ['a/b', null], ['a', 'main'], ['a/b/c', 'main'], ['a/b', '-x'], ['a/b', 'x;rm -rf ~'],
      ['a/b', '$(id)'], ['a/b', 'a`id`'], ['a/b', 'x"y'], ['a/b', '../x'], ['a/../b', 'main'], ['a/b', 'x.lock'], ['a b/c', 'main'],
    ] as const) {
      expect(reviewCheckoutTarget(repo, branch)).toBeNull()
    }
  })
})

describe('reviewerTestToolingPreStep', () => {
  it('clones the PR branch, installs the locked runners, then exports CC_REVIEW_CHECKOUT', () => {
    const step = reviewerTestToolingPreStep({
      scriptGuest: '/home/jailuser/.cc/s.test-tooling.sh',
      logGuest: '/home/jailuser/.cc/s.log',
      checkoutGuest: '/home/jailuser/review-checkout',
      target: { repo: 'acme-co/widget-app', branch: 'cc/obj-1-x' },
    })
    const clone = step.indexOf('git clone -q --depth 1 --branch "cc/obj-1-x" "https://github.com/acme-co/widget-app.git" "/home/jailuser/review-checkout"')
    const install = step.indexOf('bash "/home/jailuser/.cc/s.test-tooling.sh" "/home/jailuser/review-checkout"')
    const exp = step.indexOf('export CC_REVIEW_CHECKOUT="/home/jailuser/review-checkout"')
    expect(clone).toBeGreaterThan(-1)
    expect(install).toBeGreaterThan(clone)
    expect(exp).toBeGreaterThan(install)
    // No npx on any command line: nothing is fetched at a floating version.
    expect(step.split('\n').filter(l => !l.trim().startsWith('#')).join('\n')).not.toMatch(/\bnpx\b/)
    // Valid bash.
    execFileSync('bash', ['-n', '-c', step])
  })
  it('is empty without a PR to clone', () => {
    expect(reviewerTestToolingPreStep({ scriptGuest: '/s', logGuest: '/l', checkoutGuest: '/c', target: null })).toBe('')
  })
})

describe('switch, install, prompt', () => {
  it('is on by default; env 0 or settings 0 turns it off; an unreadable setting stays on', () => {
    expect(reviewerTestToolingEnabled({})).toBe(true)
    expect(reviewerTestToolingEnabled({ CC_REVIEWER_TEST_TOOLING_ENABLED: '0' })).toBe(false)
    expect(reviewerTestToolingEnabled({}, () => '0')).toBe(false)
    expect(reviewerTestToolingEnabled({}, () => '1')).toBe(true)
    expect(reviewerTestToolingEnabled({}, () => { throw new Error('no db') })).toBe(true)
  })
  it('copies the script (0644, no secret) where the wrapper can run it', () => {
    const dest = path.join(tmp, 'x.test-tooling.sh')
    expect(installReviewerTestTooling(dest)).toBe(true)
    expect(fs.readFileSync(dest, 'utf8')).toBe(fs.readFileSync(reviewerTestToolingScriptPath(), 'utf8'))
    expect(fs.statSync(dest).mode & 0o777).toBe(0o644)
    expect(installReviewerTestTooling(path.join(tmp, 'missing-dir', 'x.sh'))).toBe(false)
  })
  it('the prompt names the installer and the checkout, and forbids a bare npx runner', () => {
    const text = reviewerTestToolingPromptLines().join('\n')
    expect(text).toContain(`$${REVIEWER_TEST_TOOLING_ENV}`)
    expect(text).toContain('$CC_REVIEW_CHECKOUT')
    expect(text).toContain('npx --no-install vitest')
    expect(text).toMatch(/NEVER a bare `npx vitest`/)
    expect(text).toMatch(/required CI at the exact commit you graded/)
  })
})
