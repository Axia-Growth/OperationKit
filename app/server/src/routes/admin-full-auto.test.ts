/**
 * obj 901865 — Full Auto: the per-BOT switch, the "all bots in this workspace"
 * bulk action, their audit, and the pure pieces (hard stops, secret triage,
 * prompt block).
 *
 *  1. Off by default: no row, GET says off for every bot in every workspace,
 *     prompt block ''.
 *  2. Only an admin signed in in the browser switches it: a member (403 by the
 *     admin facade), an admin bearer JWT and an agent key are refused, for the
 *     per-bot switch AND the bulk action.
 *  3. One bot at a time: on for dev in ops leaves sales in ops and dev in
 *     growth off; every call is audited.
 *  4. "Turn on for all bots in this workspace": every bot that may work in ops
 *     goes on, growth is unchanged, and afterwards one bot can be turned off
 *     alone. It is not a master switch.
 *  5. The page says when a bot has no merge grant (Full Auto never creates one).
 *  6. Hard-stop secret names always ask; held names are answered; missing ask;
 *     only for a card worked by a bot with Full Auto on.
 *  7. Never touches auto_merge / auto_deploy / dev_auto_deploy / curator /
 *     code-health settings.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'
import cookieParser from 'cookie-parser'
import jwt from 'jsonwebtoken'

process.env.JWT_SECRET = 'test-secret-admin-full-auto'
const TMP_DB = path.join(os.tmpdir(), `cc-admin-full-auto-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

// The installed chat bots: dev may work in ops + growth, sales in ops only,
// writer in growth only (workspace access is granted in beforeAll).
vi.mock('../services/bots/card-owner.js', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    installedChatBots: () => [
      { slug: 'dev', name: 'Dev' },
      { slug: 'sales', name: 'Sales' },
      { slug: 'writer', name: 'Writer' },
    ],
  }
})

const { initDb, getDb } = await import('../db/index.js')
const { grantBotWorkspace } = await import('../services/agent-chat/bot-workspaces.js')
const { default: adminRouter } = await import('./admin.js')
const { createAgentKey } = await import('../lib/agent-keys.js')
const { createWorkspace } = await import('../services/workspaces.js')
const { createGrant } = await import('../services/delegated-approvals.js')
const fa = await import('../services/full-auto.js')

const ADMIN = 1
const MEMBER = 2
const OPS = 'opsws'
const GROWTH = 'growthws'
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

let server: http.Server
let baseUrl = ''
let agentKey = ''

const tokenFor = (id: number, role: string) => jwt.sign({ id, username: `user${id}`, role }, process.env.JWT_SECRET as string, { expiresIn: '1h' })

async function call(method: string, p: string, opts: { cookieAs?: [number, string]; bearer?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`
  if (opts.cookieAs) headers.Cookie = `token=${tokenFor(opts.cookieAs[0], opts.cookieAs[1])}`
  const res = await fetch(`${baseUrl}/api/admin${p}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) })
  const text = await res.text()
  let json: Loose = null
  try { json = text ? JSON.parse(text) : null } catch { /* not json */ }
  return { status: res.status, json }
}

const SETTINGS_FULL_AUTO_MUST_NOT_TOUCH = [
  'auto_merge_enabled',
  'auto_deploy_enabled',
  'dev_auto_deploy_enabled',
  'kb_curator_enabled',
  'chat_deploy_enabled',
]
const settingsSnapshot = () =>
  Object.fromEntries(
    SETTINGS_FULL_AUTO_MUST_NOT_TOUCH.map(k => [k, (getDb().prepare('SELECT value FROM settings WHERE key = ?').get(k) as { value: string } | undefined)?.value ?? null]),
  )
const codeHealthRows = () => {
  try { return (getDb().prepare('SELECT COUNT(*) AS n FROM code_health_jobs').get() as { n: number }).n } catch { return 0 }
}
const auditRows = (ws: string) => getDb().prepare('SELECT * FROM full_auto_audit WHERE workspace = ? ORDER BY id').all(ws) as Loose[]
const ws = (body: Loose, slug: string) => body.workspaces.find((w: Loose) => w.workspace === slug)
const bot = (body: Loose, w: string, slug: string) => ws(body, w).bots.find((b: Loose) => b.slug === slug)
const on = (w: string, slug: string) => fa.isFullAutoOn(getDb(), w, slug)
const putBot = (w: string, slug: string, enabled: unknown, as: { cookieAs?: [number, string]; bearer?: string } = { cookieAs: [ADMIN, 'admin'] }) =>
  call('PUT', `/full-auto/${w}/bots/${slug}`, { ...as, body: { enabled } })
const postAll = (w: string, enabled: unknown, as: { cookieAs?: [number, string]; bearer?: string } = { cookieAs: [ADMIN, 'admin'] }) =>
  call('POST', `/full-auto/${w}/all-bots`, { ...as, body: { enabled } })
const card = (agent_context: string, workspace: string) => ({ id: null, agent_context, owner_bot: null, workspace })

beforeAll(async () => {
  initDb()
  const db = getDb()
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user1', 'x', 'admin')`).run(ADMIN)
  db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (?, 'user2', 'x', 'member')`).run(MEMBER)
  createWorkspace({ slug: OPS, name: 'Ops' })
  createWorkspace({ slug: GROWTH, name: 'Growth' })
  grantBotWorkspace('dev', OPS, 'user1')
  grantBotWorkspace('dev', GROWTH, 'user1')
  grantBotWorkspace('sales', OPS, 'user1')
  grantBotWorkspace('writer', GROWTH, 'user1')
  const k = createAgentKey({ id: ADMIN, role: 'admin' }, { label: 'outside bot' }) as Loose
  if (!k.ok) throw new Error(k.error)
  agentKey = k.key.token
  const app = express()
  app.use(express.json())
  app.use(cookieParser())
  app.use('/api/admin', adminRouter)
  await new Promise<void>(resolve => { server = app.listen(0, () => resolve()) })
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(() => {
  server?.close()
  try { fs.unlinkSync(TMP_DB) } catch { /* gone */ }
})

describe('1. off by default', () => {
  it('no row, every bot off in every workspace, nothing in the prompt, copy says it ships off and is not Full access', async () => {
    const before = settingsSnapshot()
    const r = await call('GET', '/full-auto', { cookieAs: [ADMIN, 'admin'] })
    expect(r.status).toBe(200)
    expect(r.json.can_manage).toBe(true)
    expect(ws(r.json, OPS).bots.map((b: Loose) => [b.slug, b.enabled])).toEqual([['dev', false], ['sales', false]])
    expect(ws(r.json, GROWTH).bots.map((b: Loose) => [b.slug, b.enabled])).toEqual([['dev', false], ['writer', false]])
    expect(ws(r.json, OPS).on_count).toBe(0)
    expect(r.json.copy.ships_off).toContain('Off by default')
    expect(r.json.copy.ships_off).toMatch(/auto-merge.*auto-deploy.*code-health.*curator/)
    expect(r.json.copy.not_full_access).toContain('autonomy level')
    expect(r.json.copy.not_full_access).toContain('no one new tools or keys')
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM bot_full_auto').get()).toEqual({ n: 0 })
    expect(on(OPS, 'dev')).toBe(false)
    expect(fa.fullAutoPromptBlock(getDb(), card('dev', OPS))).toBe('')
    expect(settingsSnapshot()).toEqual(before)
  })
})

describe('2. only an admin in the browser switches it', () => {
  it('a member cannot read or switch it', async () => {
    expect((await call('GET', '/full-auto', { cookieAs: [MEMBER, 'member'] })).status).toBe(403)
    expect((await putBot(OPS, 'dev', true, { cookieAs: [MEMBER, 'member'] })).status).toBe(403)
    expect((await postAll(OPS, true, { cookieAs: [MEMBER, 'member'] })).status).toBe(403)
    expect(on(OPS, 'dev')).toBe(false)
  })
  it('an admin bearer token cannot switch it', async () => {
    const r = await putBot(OPS, 'dev', true, { bearer: tokenFor(ADMIN, 'admin') })
    expect(r.status).toBe(403)
    expect(r.json.code).toBe('owner_only')
    const all = await postAll(OPS, true, { bearer: tokenFor(ADMIN, 'admin') })
    expect(all.status).toBe(403)
    expect(all.json.code).toBe('owner_only')
    expect(on(OPS, 'dev')).toBe(false)
  })
  it('an agent key cannot switch it', async () => {
    expect((await putBot(OPS, 'dev', true, { bearer: agentKey })).status).toBe(403)
    expect((await postAll(OPS, true, { bearer: agentKey })).status).toBe(403)
    expect(on(OPS, 'dev')).toBe(false)
    expect(auditRows(OPS)).toHaveLength(0)
  })
  it('bad body, unknown workspace and a bot that does not work here are refused', async () => {
    expect((await putBot(OPS, 'dev', 'yes')).status).toBe(400)
    expect((await postAll(OPS, 'yes')).status).toBe(400)
    expect((await putBot('nope', 'dev', true)).status).toBe(404)
    expect((await postAll('nope', true)).status).toBe(404)
    // writer may work in growth only.
    expect((await putBot(OPS, 'writer', true)).status).toBe(404)
    expect((await putBot(OPS, 'ghost', true)).status).toBe(404)
    expect(auditRows(OPS)).toHaveLength(0)
  })
})

describe('3. one bot at a time, audited', () => {
  it('on for dev in ops leaves sales in ops and dev in growth off; off again; each call is one audit row', async () => {
    const before = settingsSnapshot()
    const chBefore = codeHealthRows()
    const r1 = await putBot(OPS, 'dev', true)
    expect(r1.status).toBe(200)
    expect(r1.json.changed).toEqual([{ workspace: OPS, slug: 'dev', enabled: true, changed: true }])
    expect(bot(r1.json, OPS, 'dev')).toMatchObject({ enabled: true, updated_by: 'user1' })
    expect(bot(r1.json, OPS, 'sales')).toMatchObject({ enabled: false })
    expect(bot(r1.json, GROWTH, 'dev')).toMatchObject({ enabled: false })
    expect(on(OPS, 'dev')).toBe(true)
    expect(on(OPS, 'sales')).toBe(false)
    expect(on(GROWTH, 'dev')).toBe(false)
    expect(fa.fullAutoPairs(getDb())).toEqual([{ workspace: OPS, slug: 'dev' }])

    const again = await putBot(OPS, 'dev', true)
    expect(again.json.changed[0].changed).toBe(false)

    const off = await putBot(OPS, 'dev', false)
    expect(off.json.changed[0].changed).toBe(true)
    expect(on(OPS, 'dev')).toBe(false)

    const rows = auditRows(OPS)
    expect(rows.map(r => [r.slug, r.previous, r.enabled, r.via, r.actor, r.user_id])).toEqual([
      ['dev', 0, 1, 'bot', 'user1', ADMIN],
      ['dev', 1, 1, 'bot', 'user1', ADMIN],
      ['dev', 1, 0, 'bot', 'user1', ADMIN],
    ])
    expect(auditRows(GROWTH)).toHaveLength(0)
    const feed = getDb().prepare("SELECT * FROM activity_log WHERE json_extract(metadata, '$.kind') = 'full_auto_setting'").all() as Loose[]
    expect(feed).toHaveLength(3)
    // Nothing install-wide moved.
    expect(settingsSnapshot()).toEqual(before)
    expect(codeHealthRows()).toBe(chBefore)
  })
})

describe('4. "Turn on for all bots in this workspace" is a bulk action, not a master switch', () => {
  it('turns on every bot in ops only; one bot can then be turned off alone; growth untouched', async () => {
    const before = settingsSnapshot()
    const growthAuditBefore = auditRows(GROWTH).length
    const all = await postAll(OPS, true)
    expect(all.status).toBe(200)
    expect(all.json.changed.map((c: Loose) => [c.slug, c.enabled, c.changed])).toEqual([['dev', true, true], ['sales', true, true]])
    expect(on(OPS, 'dev')).toBe(true)
    expect(on(OPS, 'sales')).toBe(true)
    expect(ws(all.json, OPS).on_count).toBe(2)
    // The other workspace: unchanged, for the bot that works in both too.
    expect(on(GROWTH, 'dev')).toBe(false)
    expect(on(GROWTH, 'writer')).toBe(false)
    expect(ws(all.json, GROWTH).on_count).toBe(0)
    expect(auditRows(GROWTH)).toHaveLength(growthAuditBefore)
    // One audit row per bot, marked as the bulk action.
    expect(auditRows(OPS).slice(-2).map(r => [r.slug, r.enabled, r.via])).toEqual([['dev', 1, 'all_bots'], ['sales', 1, 'all_bots']])

    // Not a master switch: sales off on its own, dev stays on.
    const salesOff = await putBot(OPS, 'sales', false)
    expect(salesOff.status).toBe(200)
    expect(on(OPS, 'sales')).toBe(false)
    expect(on(OPS, 'dev')).toBe(true)
    expect(ws(salesOff.json, OPS).on_count).toBe(1)

    // The off twin clears every bot here, still only here.
    await putBot(GROWTH, 'writer', true)
    const allOff = await postAll(OPS, false)
    expect(allOff.status).toBe(200)
    expect(on(OPS, 'dev')).toBe(false)
    expect(on(OPS, 'sales')).toBe(false)
    expect(on(GROWTH, 'writer')).toBe(true)
    await putBot(GROWTH, 'writer', false)
    expect(settingsSnapshot()).toEqual(before)
  })

  it('a bot that lost its workspace keeps showing (so it can be turned off) and is not re-enabled by the bulk action', async () => {
    // A row left from before writer lost ops (written directly: the route refuses it).
    fa.setBotFullAuto(getDb(), { workspace: OPS, slug: 'writer', enabled: true, actor: 'user1', userId: ADMIN })
    const g = await call('GET', '/full-auto', { cookieAs: [ADMIN, 'admin'] })
    expect(bot(g.json, OPS, 'writer')).toMatchObject({ enabled: true, in_workspace: false })
    expect(ws(g.json, OPS).on_count).toBe(0)
    // It can be switched off alone.
    expect((await putBot(OPS, 'writer', false)).status).toBe(200)
    expect(on(OPS, 'writer')).toBe(false)
    // Turning it back on is refused, and "all bots on" does not include it.
    expect((await putBot(OPS, 'writer', true)).status).toBe(404)
    const all = await postAll(OPS, true)
    expect(all.json.changed.map((c: Loose) => c.slug)).toEqual(['dev', 'sales'])
    expect(on(OPS, 'writer')).toBe(false)
    await postAll(OPS, false)
  })
})

describe('5. merge grant status on the page', () => {
  it('a bot on with no merge grant says a grant is still required; its grant is shown once it exists, on its row only', async () => {
    await putBot(OPS, 'dev', true)
    const none = await call('GET', '/full-auto', { cookieAs: [ADMIN, 'admin'] })
    expect(bot(none.json, OPS, 'dev').merge_grants).toEqual([])
    expect(bot(none.json, OPS, 'dev').merge_note).toContain('Full Auto never creates a grant')
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM delegation_grants').get()).toEqual({ n: 0 })

    createGrant(getDb(), {
      grantor: { id: ADMIN, username: 'user1' },
      botName: 'dev',
      agentSlug: 'dev',
      workspace: OPS,
      actions: ['merge'],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      allowedWorkspaces: [OPS, GROWTH],
    })
    const some = await call('GET', '/full-auto', { cookieAs: [ADMIN, 'admin'] })
    expect(bot(some.json, OPS, 'dev').merge_grants).toHaveLength(1)
    expect(bot(some.json, OPS, 'dev').merge_grants[0]).toMatchObject({ agent_slug: 'dev', standing_merge: false })
    expect(bot(some.json, OPS, 'dev').merge_note).toContain('without asking you each time')
    // Another bot here, and the same bot in growth, have no grant.
    expect(bot(some.json, OPS, 'sales').merge_grants).toEqual([])
    expect(bot(some.json, GROWTH, 'dev').merge_grants).toEqual([])
    await putBot(OPS, 'dev', false)
  })
})

describe('6. hard stops and secret triage', () => {
  it('the hard-stop list names every stop from the brief', () => {
    expect(fa.FULL_AUTO_HARD_STOPS.map(h => h.key)).toEqual(
      expect.arrayContaining(['money', 'credentials', 'dns_access', 'reserved_pr', 'production_issue', 'codeql', 'unreviewed', 'deploy']),
    )
  })

  it('bank / payment and DNS / Cloudflare names are hard stops; ordinary vendor keys are not', () => {
    for (const n of ['STRIPE_SECRET_KEY', 'BANK_ACCOUNT_NUMBER', 'IBAN', 'PLAID_SECRET', 'PAYPAL_CLIENT_SECRET', 'CREDIT_CARD_NUMBER', 'MERCURY_API_TOKEN']) {
      expect(fa.isHardStopSecretName(n)).toBe('money')
    }
    for (const n of ['CLOUDFLARE_API_TOKEN', 'CF_ACCESS_CLIENT_SECRET', 'GODADDY_API_KEY', 'ROUTE53_KEY']) {
      expect(fa.isHardStopSecretName(n)).toBe('dns_access')
    }
    for (const n of ['APIFY_API_TOKEN', 'FIRECRAWL_API_KEY', 'HUNTER_API_KEY', 'OPENAI_API_KEY']) {
      expect(fa.isHardStopSecretName(n)).toBeNull()
    }
  })

  it('off: every name asks, even a held one', () => {
    const t = fa.triageSecretRequest(getDb(), card('writer', GROWTH), GROWTH, ['APIFY_API_TOKEN'], () => true)
    expect(t).toEqual({ ask: ['APIFY_API_TOKEN'], available: [], hardStop: [] })
  })

  it('on for the card\'s bot: held → answered, missing → asks, hard stop held → still asks; another bot or workspace still asks', () => {
    fa.setBotFullAuto(getDb(), { workspace: GROWTH, slug: 'writer', enabled: true, actor: 'user1', userId: ADMIN })
    const held = new Set(['APIFY_API_TOKEN', 'STRIPE_SECRET_KEY', 'CLOUDFLARE_API_TOKEN'])
    const t = fa.triageSecretRequest(getDb(), card('writer', GROWTH), GROWTH, ['APIFY_API_TOKEN', 'MISSING_KEY', 'STRIPE_SECRET_KEY', 'CLOUDFLARE_API_TOKEN'], n => held.has(n))
    expect(t.available).toEqual(['APIFY_API_TOKEN'])
    expect(t.ask).toEqual(['MISSING_KEY', 'STRIPE_SECRET_KEY', 'CLOUDFLARE_API_TOKEN'])
    expect(t.hardStop).toEqual(['STRIPE_SECRET_KEY', 'CLOUDFLARE_API_TOKEN'])
    // A lookup that throws is "not held" (fail closed = ask).
    expect(fa.triageSecretRequest(getDb(), card('writer', GROWTH), GROWTH, ['APIFY_API_TOKEN'], () => { throw new Error('x') }).ask).toEqual(['APIFY_API_TOKEN'])
    // Another bot in the same workspace is still off.
    expect(fa.triageSecretRequest(getDb(), card('dev', GROWTH), GROWTH, ['APIFY_API_TOKEN'], () => true).available).toEqual([])
    // A card no bot works (general) is still off.
    expect(fa.triageSecretRequest(getDb(), card('general', GROWTH), GROWTH, ['APIFY_API_TOKEN'], () => true).available).toEqual([])
    // The other workspace is still off.
    expect(fa.triageSecretRequest(getDb(), card('writer', OPS), OPS, ['APIFY_API_TOKEN'], () => true).available).toEqual([])
  })

  it('on: the prompt block lists every hard stop and says it is not Full access', () => {
    const block = fa.fullAutoPromptBlock(getDb(), card('writer', GROWTH))
    expect(block).toContain('Full Auto is on for you in this workspace')
    for (const h of fa.FULL_AUTO_HARD_STOPS) expect(block).toContain(h.label)
    expect(block).toContain('not Full access')
    expect(block).toContain('Merged is not deployed')
    expect(fa.fullAutoPromptBlock(getDb(), card('dev', GROWTH))).toBe('')
    expect(fa.fullAutoPromptBlock(getDb(), card('writer', OPS))).toBe('')
    fa.setBotFullAuto(getDb(), { workspace: GROWTH, slug: 'writer', enabled: false, actor: 'user1', userId: ADMIN })
    expect(fa.fullAutoPromptBlock(getDb(), card('writer', GROWTH))).toBe('')
  })
})
