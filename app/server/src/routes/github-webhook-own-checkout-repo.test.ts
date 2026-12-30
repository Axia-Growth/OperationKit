/**
 * obj 905279 (loop L-57) — merged PRs 1306 and 1307 left no deploy record.
 *
 * The live install is set up like this (see internal-deploy-records.live-setup.test.ts):
 *   settings.install_harness_repo = "your-org/operationkit"   (the shipped placeholder)
 *   HARNESS_REPO                  = unset
 *   the server's own checkout     = a clone of the install's own repo
 *
 * So `selfRepo()` is the placeholder, a merge to the install's own main is
 * "plainly another repo", and that branch wrote NO record. The missed-merge
 * sweep asked GitHub about the placeholder repo and caught nothing either.
 * Whichever webhook copy came first (repo hook or organisation hook: same
 * delivery id, so the second copy is answered "duplicate"), nothing was written.
 *
 * Now a merge to main of the repo the server runs from always leaves exactly
 * ONE 'skipped' record, and still never deploys. The real merged-PR route, a
 * real SQLite DB, a payload of the same shape as GitHub delivery
 * 3862411975522779138 (PR 1306). Repo names are neutral (the public-tree build
 * rewrites this install's real name into the placeholder itself).
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import crypto from 'crypto'
import express from 'express'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-ghwebhook-own-checkout-'))
const CHECKOUT = path.join(TMP, 'checkout')
fs.mkdirSync(path.join(CHECKOUT, '.git'), { recursive: true })
fs.writeFileSync(
  path.join(CHECKOUT, '.git', 'config'),
  '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:Acme-Org/Harness-App.git\n',
)

process.env.CC_REPO_DIR = CHECKOUT
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.JWT_SECRET = 'test-secret-ghwebhook-own-checkout'
process.env.GITHUB_WEBHOOK_SECRET = 'test-webhook-secret'
process.env.PREVIEW_SPOOL_DIR = path.join(TMP, 'spool')
process.env.PREVIEW_SPOOL_HOST_KICK = '0'
delete process.env.HARNESS_REPO
delete process.env.CC_AUTO_DEPLOY
delete process.env.CC_MERGED_PR_CATCHUP
delete process.env.ANTHROPIC_API_KEY

const triggerCalls: string[] = []
vi.mock('../services/auto-deploy.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    // Never reached in this file: counted so a test can prove no deploy was started.
    triggerAutoDeploy: (reason: string) => {
      triggerCalls.push(reason)
      return { triggered: false, reason: 'script-missing', detail: 'test' }
    },
  }
})

const { initDb, getDb } = await import('../db/index.js')
const { default: githubWebhookRouter, resetDeliveryDedupe } = await import('./github-webhook.js')
const { selfRepo, shouldAutoDeploy, AUTO_DEPLOY_BOT_SLUG } = await import('../services/auto-deploy.js')
const { runMergedPrCatchup, catchupRepos } = await import('../services/merged-pr-catchup.js')

const PLACEHOLDER = 'your-org/operationkit'
const OWN_REPO = 'Acme-Org/Harness-App'
const SHA_1306 = 'f9e3728a6226aa903ef1e7c4e1d9a0230f8afbd2'
const SHA_1307 = 'f8d45a0a5830e82f96e6adc48d3c6f2dd97c8f18'
const DELIVERY_1306 = '8696f3be-03c5-11f2-92de-28a0e8d24295'

interface Row { id: number; bot_slug: string; status: string; to_sha: string | null; detail: string | null }
const rows = () => getDb().prepare('SELECT id, bot_slug, status, to_sha, detail FROM dev_ops_deploys ORDER BY id').all() as Row[]

let server: http.Server
let baseUrl: string

beforeAll(async () => {
  initDb()
  const app = express()
  app.use('/api/webhooks/github', express.raw({ type: '*/*', limit: '5mb' }), githubWebhookRouter)
  await new Promise<void>(r => { server = app.listen(0, () => r()) })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  baseUrl = `http://127.0.0.1:${addr.port}`
})

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()))
  try { getDb().close() } catch { /* closed */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  const db = getDb()
  for (const t of ['changelog_entries', 'dev_ops_deploys']) db.prepare(`DELETE FROM ${t}`).run()
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_deploy_enabled', '1')").run()
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('install_harness_repo', ?)").run(PLACEHOLDER)
  db.prepare("DELETE FROM settings WHERE key = 'merged_pr_catchup_enabled'").run()
  resetDeliveryDedupe()
  triggerCalls.length = 0
  vi.restoreAllMocks()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

/** Same keys and nesting as the PR 1306 merged delivery GitHub sent (action, number, organization, pull_request, repository, sender). */
function mergedPayload(pr: number, sha: string, repo = OWN_REPO): string {
  const [owner] = repo.split('/')
  return JSON.stringify({
    action: 'closed',
    number: pr,
    pull_request: {
      number: pr,
      state: 'closed',
      merged: true,
      html_url: `https://github.com/${repo}/pull/${pr}`,
      merge_commit_sha: sha,
      merged_at: '2026-12-29T20:22:11Z',
      title: 'Jail: copy lost jail output back into the card transcript',
      body: 'Operation Kit objective #905255',
      user: { login: 'ava637' },
      merged_by: { login: 'ava637' },
      labels: [],
      base: { ref: 'main', repo: { full_name: repo } },
      head: { ref: 'cc/obj-905255-jail-output', repo: { full_name: repo } },
    },
    repository: { full_name: repo, name: repo.split('/')[1], owner: { login: owner }, default_branch: 'main' },
    organization: { login: owner },
    sender: { login: 'ava637' },
  })
}

async function deliver(raw: string, delivery: string, contentType = 'application/json') {
  const sig = 'sha256=' + crypto.createHmac('sha256', 'test-webhook-secret').update(raw).digest('hex')
  const res = await fetch(`${baseUrl}/api/webhooks/github`, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
      'X-GitHub-Event': 'pull_request',
      'X-GitHub-Delivery': delivery,
      'X-Hub-Signature-256': sig,
    },
    body: raw,
  })
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

/** The auto-deploy decision runs once the response is sent; give it a moment. */
async function settle(want: number) {
  for (let i = 0; i < 50 && rows().length < want; i++) await new Promise(r => setTimeout(r, 10))
  await new Promise(r => setTimeout(r, 20))
}

describe('the live setup: deploy setting holds the placeholder, the server runs from its own repo', () => {
  it('reproduces the setup: selfRepo() is the placeholder and the merge is not on the deploy path', () => {
    expect(selfRepo()).toBe(PLACEHOLDER)
    expect(shouldAutoDeploy({ repo: OWN_REPO, baseRef: 'main' })).toBe(false)
    expect(catchupRepos()).toEqual([PLACEHOLDER, OWN_REPO.toLowerCase()])
  })

  it('PR 1306: the first copy writes ONE skipped record; the second copy (same delivery id) is a duplicate and writes nothing more', async () => {
    const raw = mergedPayload(1306, SHA_1306)
    const first = await deliver(raw, DELIVERY_1306)
    expect(first.status).toBe(200)
    expect(first.body.duplicate).toBeUndefined()
    expect(first.body.entryId).toBeTruthy()
    await settle(1)

    const second = await deliver(raw, DELIVERY_1306)
    expect(second.body).toEqual({ ok: true, duplicate: true, delivery: DELIVERY_1306 })
    await settle(2)

    const all = rows()
    expect(all).toHaveLength(1)
    expect(all[0].bot_slug).toBe(AUTO_DEPLOY_BOT_SLUG)
    expect(all[0].status).toBe('skipped')
    expect(all[0].to_sha).toBe(SHA_1306)
    expect(all[0].detail).toContain('PR #1306')
    expect(all[0].detail).toContain(`"${OWN_REPO}", the repo this server's own checkout runs from`)
    expect(all[0].detail).toContain(`"${PLACEHOLDER}"`)
    expect(triggerCalls).toHaveLength(0) // which merges deploy is unchanged: none here
  })

  it('PR 1307: a first copy whose body cannot be read gives its delivery id back, so the readable copy is handled, not "duplicate"', async () => {
    const delivery = '1b02ca5c-03c4-11f2-9f40-39de3a00d9df'
    const raw = mergedPayload(1307, SHA_1307)
    // e.g. a hook set to form encoding: signed correctly, not JSON.
    const formCopy = await deliver(`payload=${encodeURIComponent(raw)}`, delivery, 'application/x-www-form-urlencoded')
    expect(formCopy.body).toEqual({ ok: false, error: 'invalid JSON body' })

    const jsonCopy = await deliver(raw, delivery)
    expect(jsonCopy.body.duplicate).toBeUndefined()
    expect(jsonCopy.body.entryId).toBeTruthy()
    await settle(1)

    const all = rows()
    expect(all).toHaveLength(1)
    expect(all[0].status).toBe('skipped')
    expect(all[0].to_sha).toBe(SHA_1307)
    expect(triggerCalls).toHaveLength(0)
  })

  it('a merge in plainly another repo still writes no record', async () => {
    await deliver(mergedPayload(77, SHA_1307, 'Acme-Org/some-other-repo'), 'other-repo-delivery')
    await settle(1)
    expect(rows()).toHaveLength(0)
    expect(triggerCalls).toHaveLength(0)
  })
})

describe('missed-merge sweep on the live setup', () => {
  const ghFor = (merges: Array<{ number: number; sha: string }>) =>
    vi.fn(async (args: string[]) => {
      if (args[0] === 'repo' && args[1] === 'view') {
        if (args[2] === OWN_REPO.toLowerCase()) return OWN_REPO
        throw new Error('Could not resolve to a Repository')
      }
      if (args[0] === 'pr' && args[1] === 'list') {
        const repo = args[args.indexOf('--repo') + 1]
        if (repo !== OWN_REPO) throw new Error(`GraphQL: Could not resolve to a Repository with the name '${repo}'.`)
        return JSON.stringify(
          merges.map(m => ({
            number: m.number,
            mergeCommit: { oid: m.sha },
            mergedAt: '2026-12-29T20:22:11Z',
            title: `PR ${m.number}`,
            body: '',
            baseRefName: 'main',
            headRefName: `cc/obj-${m.number}`,
            author: { login: 'ava637' },
            mergedBy: { login: 'ava637' },
            labels: [],
          })),
        )
      }
      throw new Error(`unexpected gh ${args.join(' ')}`)
    })

  it('a merge whose webhook copies all did nothing is caught: ONE skipped record, under the name GitHub spells, never a deploy', async () => {
    const gh = ghFor([{ number: 1306, sha: SHA_1306 }, { number: 1307, sha: SHA_1307 }])
    const now = () => Date.parse('2026-12-29T21:00:00Z')

    const r = await runMergedPrCatchup({ gh, now })
    expect(r).toEqual({ checked: 2, handled: 2 })
    const all = rows()
    expect(all.map(x => [x.status, x.to_sha])).toEqual([['skipped', SHA_1306], ['skipped', SHA_1307]])
    expect(all[0].detail).toContain(`"${OWN_REPO}"`)
    const entries = getDb().prepare('SELECT repo FROM changelog_entries ORDER BY pr_number').all() as Array<{ repo: string }>
    expect(entries.map(e => e.repo)).toEqual([OWN_REPO, OWN_REPO])

    // A second pass and then a late real webhook copy write nothing more.
    expect(await runMergedPrCatchup({ gh, now })).toEqual({ checked: 2, handled: 0 })
    await deliver(mergedPayload(1306, SHA_1306), 'late-copy-1306')
    await settle(3)
    expect(rows()).toHaveLength(2)
    expect(triggerCalls).toHaveLength(0)
  })

  it('a merge the webhook already recorded is left alone', async () => {
    await deliver(mergedPayload(1306, SHA_1306), DELIVERY_1306)
    await settle(1)
    const gh = ghFor([{ number: 1306, sha: SHA_1306 }])
    expect(await runMergedPrCatchup({ gh, now: () => Date.parse('2026-12-29T21:00:00Z') })).toEqual({ checked: 1, handled: 0 })
    expect(rows()).toHaveLength(1)
  })

  it('without the checkout the sweep reads only the deploy setting\'s repo, as before', () => {
    expect(catchupRepos(PLACEHOLDER, '')).toEqual([PLACEHOLDER])
    expect(catchupRepos(OWN_REPO, OWN_REPO.toLowerCase())).toEqual([OWN_REPO])
    expect(catchupRepos('', OWN_REPO.toLowerCase())).toEqual([OWN_REPO.toLowerCase()])
    expect(catchupRepos('', '')).toEqual([])
  })
})
