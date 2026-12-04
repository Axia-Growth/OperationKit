/**
 * The GitHub twin's own contract (obj 902048): seeded state, remembered writes,
 * signed webhooks, loud failure on routes it does not implement, determinism.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import http from 'node:http'
import crypto from 'node:crypto'
import { GithubTwin } from './github-twin.js'
import { createGhRunner, applyJq } from './gh-cli.js'

const REPO = 'twin-org/twin-app'
const SECRET = 'twin-unit-not-a-secret'

let twin: GithubTwin
let sink: http.Server
let sinkUrl = ''
const received: Array<{ event: string; sig: string; body: string }> = []

beforeEach(async () => {
  received.length = 0
  sink = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      received.push({ event: String(req.headers['x-github-event']), sig: String(req.headers['x-hub-signature-256']), body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200).end('{}')
    })
  })
  await new Promise<void>((r) => sink.listen(0, '127.0.0.1', r))
  const a = sink.address() as { port: number }
  sinkUrl = `http://127.0.0.1:${a.port}/hook`
  twin = new GithubTwin()
  await twin.start()
  twin.seed({ repos: [{ full_name: REPO }], webhooks: [{ url: sinkUrl, secret: SECRET, events: [] }] })
})

afterEach(async () => {
  await twin.stop()
  await new Promise<void>((r) => sink.close(() => r()))
})

const j = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${twin.baseUrl}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, body: (await res.json()) as any }
}

describe('GithubTwin', () => {
  it('refuses a PR for a branch that was never pushed, like GitHub', async () => {
    const r = await j('POST', `/repos/${REPO}/pulls`, { title: 't', head: 'nope', base: 'main' })
    expect(r.status).toBe(422)
  })

  it('remembers writes: opened PR is listed, read back, its files served, then merged', async () => {
    twin.push(REPO, 'feat', ['a.ts', 'b.tsx'])
    const opened = await j('POST', `/repos/${REPO}/pulls`, { title: 'Feat', head: 'feat', base: 'main' })
    expect(opened.status).toBe(201)
    expect((await j('GET', `/repos/${REPO}/pulls?state=open&head=twin-org:feat`)).body.map((p: { number: number }) => p.number)).toEqual([1])
    expect((await j('GET', `/repos/${REPO}/pulls/1/files`)).body.map((f: { filename: string }) => f.filename)).toEqual(['a.ts', 'b.tsx'])

    const merged = await j('PUT', `/repos/${REPO}/pulls/1/merge`, { sha: opened.body.head.sha })
    expect(merged.body.merged).toBe(true)
    const after = (await j('GET', `/repos/${REPO}/pulls/1`)).body
    expect(after).toMatchObject({ state: 'closed', merged: true })
    expect((await j('GET', `/repos/${REPO}/pulls?state=open`)).body).toEqual([])
  })

  it('a merge pinned to a stale head is refused (--match-head-commit)', async () => {
    twin.push(REPO, 'feat', ['a.ts'])
    await j('POST', `/repos/${REPO}/pulls`, { title: 'Feat', head: 'feat' })
    expect((await j('PUT', `/repos/${REPO}/pulls/1/merge`, { sha: 'f'.repeat(40) })).status).toBe(409)
  })

  it('sends signed webhooks only when drained, in order', async () => {
    twin.push(REPO, 'feat', ['a.ts'])
    await j('POST', `/repos/${REPO}/pulls`, { title: 'Feat', head: 'feat' })
    await j('PUT', `/repos/${REPO}/pulls/1/merge`, {})
    expect(received).toEqual([])
    const sent = await twin.drainWebhooks()
    expect(sent.map((d) => [d.event, (d.payload as { action: string }).action])).toEqual([['pull_request', 'opened'], ['pull_request', 'closed']])
    for (const r of received) {
      expect(r.sig).toBe('sha256=' + crypto.createHmac('sha256', SECRET).update(r.body).digest('hex'))
    }
  })

  it('commit statuses and check runs roll up into the combined status', async () => {
    const sha = twin.push(REPO, 'feat', ['a.ts'])
    expect((await j('GET', `/repos/${REPO}/commits/${sha}/status`)).body.state).toBe('pending')
    await j('POST', `/repos/${REPO}/statuses/${sha}`, { state: 'success', context: 'harness/test-agent' })
    await j('POST', `/repos/${REPO}/check-runs`, { name: 'gate', head_sha: sha, status: 'completed', conclusion: 'success' })
    expect((await j('GET', `/repos/${REPO}/commits/feat/status`)).body.state).toBe('success')
    await j('POST', `/repos/${REPO}/check-runs`, { name: 'unit', head_sha: sha, status: 'completed', conclusion: 'failure' })
    expect((await j('GET', `/repos/${REPO}/commits/${sha}/status`)).body.state).toBe('failure')
  })

  it('records a route it does not implement instead of pretending', async () => {
    expect((await j('GET', `/repos/${REPO}/rules/branches/main`)).status).toBe(404)
    expect(twin.unhandled).toEqual([`GET /repos/${REPO}/rules/branches/main`])
  })

  it('is deterministic: the same operations give the same shas and timestamps', async () => {
    const run = async () => {
      const t = new GithubTwin()
      await t.start()
      t.seed({ repos: [{ full_name: REPO }] })
      t.push(REPO, 'feat', ['a.ts'])
      const res = await fetch(`${t.baseUrl}/repos/${REPO}/pulls`, { method: 'POST', body: JSON.stringify({ title: 'x', head: 'feat' }) })
      const pr = (await res.json()) as { head: { sha: string }; created_at: string }
      await t.stop()
      return [pr.head.sha, pr.created_at]
    }
    expect(await run()).toEqual(await run())
  })
})

describe('gh CLI adapter', () => {
  it('answers gh api / pr view / pr list from twin state', async () => {
    const gh = createGhRunner(twin, { defaultRepo: REPO })
    twin.push(REPO, 'cc/obj-1-x', ['app/server/src/x.ts'])
    await j('POST', `/repos/${REPO}/pulls`, { title: 'X', head: 'cc/obj-1-x' })
    expect(await gh(['api', `repos/${REPO}/pulls/1/files`, '--paginate', '--jq', '.[].filename'])).toBe('app/server/src/x.ts')
    expect(JSON.parse(await gh(['pr', 'view', '1', '--repo', REPO, '--json', 'state,headRefName']))).toEqual({ state: 'OPEN', headRefName: 'cc/obj-1-x' })
    expect(JSON.parse(await gh(['pr', 'list', '--repo', REPO, '--head', 'cc/obj-1-x', '--state', 'all', '--json', 'number,url']))).toEqual([
      { number: 1, url: `https://github.com/${REPO}/pull/1` },
    ])
    const sha = await gh(['api', `repos/${REPO}/pulls/1`, '--jq', '.head.sha'])
    expect(sha).toMatch(/^[0-9a-f]{40}$/)
    await gh(['api', '-X', 'POST', `repos/${REPO}/statuses/${sha}`, '-f', 'state=success', '-f', 'context=harness/test-agent'])
    expect(await gh(['api', `repos/${REPO}/commits/${sha}/status`, '--jq', '.state'])).toBe('success')
  })

  it('fails like gh on a missing PR, and loudly on an unsupported command', async () => {
    const gh = createGhRunner(twin, { defaultRepo: REPO })
    await expect(gh(['pr', 'view', '99', '--repo', REPO, '--json', 'state'])).rejects.toThrow(/HTTP 404/)
    await expect(gh(['run', 'view', '1', '--log-failed'])).rejects.toThrow(/unsupported gh command/)
    expect(twin.unhandled).toContain('gh run view 1 --log-failed')
  })

  it('jq subset', () => {
    expect(applyJq({ a: { b: 'x' } }, '.a.b')).toBe('x')
    expect(applyJq([{ n: 1 }, { n: 2 }], '.[].n')).toBe('1\n2')
    expect(applyJq([{ n: 1 }], '.[0].n')).toBe('1')
    expect(applyJq([1, 2, 3], 'length')).toBe('3')
    expect(applyJq({ a: 1 }, '.')).toBe('{"a":1}')
    expect(() => applyJq({}, '.a | .b')).toThrow(/unsupported jq/)
  })
})
