/**
 * Rules a bot, a worker or the system writes carry their why and END unless a
 * person renews them (obj 904956, "rule proliferation"). A rule a person wrote
 * never ends. Nothing is deleted and no row is rewritten: an ended rule stays in
 * the history, and a renewal is its own `rule.renewed` event.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-memlog-rules-sunset-'))
process.env.DB_PATH = path.join(TMP, 'main.db')
process.env.CC_MEMORY_DIR = path.join(TMP, 'memory')

const { initDb, getDb } = await import('../../db/index.js')
const { closeMemoryStore, withMemoryReader, appendEvents } = await import('./store.js')
const rules = await import('./rules.js')
const { RULE_SUNSET_DEFAULT_DAYS, RULE_SUNSET_DAYS_SETTING, RULE_SUNSET_STARTED_SETTING } = await import('../../../../shared/memory-log.js')

type Db = ReturnType<typeof getDb>
type By = Parameters<typeof rules.recordRule>[3]

const OWNER_ID = 61
const MEMBER_ID = 62
const OWNER = { kind: 'sender' as const, sender: { kind: 'owner' as const, verified: true, label: 'Operator', username: 'operator' } }
/** PR 1264's shape: an admin presses Accept in the app, so the rule is authored as that admin. */
const ADMIN_BROWSER = { kind: 'user' as const, userId: OWNER_ID, browser: true }
const MEMBER_BROWSER = { kind: 'user' as const, userId: MEMBER_ID, browser: true }
const BOT = { kind: 'bot' as const, slug: 'operation-kit-dev' }
const WORKER = { kind: 'worker' as const, sessionId: 'cc-904956-1' }
const SYSTEM = { kind: 'system' as const, label: 'lessons-review' }
const AGENT_KEY = { kind: 'sender' as const, sender: { kind: 'api' as const, verified: false, label: 'agent key', username: null } }
const AGENT_RELAY = { kind: 'sender' as const, sender: { kind: 'agent' as const, verified: false, label: 'Ops relay', username: null } }

const DAY = 86_400_000
const T0 = Date.UTC(2026, 11, 1, 9, 0, 0)
const iso = (t: number) => new Date(t).toISOString()

let db: Db
let run = 0
let card = 0
let seq = 0

beforeAll(() => {
  initDb()
  db = getDb()
  db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('alpha', 'Alpha')").run()
  db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'operator', 'x', 'admin')`).run(OWNER_ID)
  db.prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, role) VALUES (?, 'dana', 'x', 'member')`).run(MEMBER_ID)
  card = Number(db.prepare(`INSERT INTO objectives (title, workspace, project, status) VALUES ('Alpha card', 'alpha', 'demo', 'working')`).run().lastInsertRowid)
})

afterAll(() => {
  closeMemoryStore()
  fs.rmSync(TMP, { recursive: true, force: true })
})

beforeEach(() => {
  closeMemoryStore()
  run++
  process.env.CC_MEMORY_DIR = path.join(TMP, `memory-${run}`)
  db.prepare('DELETE FROM settings WHERE key = ?').run(RULE_SUNSET_DAYS_SETTING)
})

/** Record one rule at T0; returns its uid. */
function rule(text: string, by: By, extra: Partial<Parameters<typeof rules.recordRule>[2]> = {}, now = T0): string {
  seq++
  const uid = extra.uid ?? `sunset:${seq}`
  const out = rules.recordRule(db, 'alpha', { uid, occurred_at: iso(now + seq), text, raw_ref: `test:sunset#${seq}`, ...extra }, by, { now })
  expect(out.errors).toBe(0)
  return uid
}

const at = (t: number, ctx: Parameters<typeof rules.effectiveRules>[1] = {}) => rules.effectiveRules('alpha', ctx, { now: t })
const find = <T extends { uid: string }>(list: T[], uid: string): T | undefined => list.find(v => v.uid === uid)

describe('a rule a bot, a worker or the system writes needs its why', () => {
  it('is refused with no why, for each non-person author; nothing is written', () => {
    for (const by of [BOT, SYSTEM, AGENT_KEY, AGENT_RELAY] as By[]) {
      expect(() => rule('Skip the smoke test on small changes', by)).toThrow(/needs its why/)
    }
    expect(() => rule('Skip the smoke test on small changes', WORKER, { card_id: card })).toThrow(rules.RuleRefusedError)
    expect(at(T0).effective).toEqual([])
    expect(at(T0).history).toEqual([])
  })

  it("a person's rule with no why is still valid, as before", () => {
    const uid = rule('Never merge on Fridays', OWNER)
    expect(find(at(T0).effective, uid)).toMatchObject({ author: 'owner', why: null, ends_at: null })
  })
})

describe('it gets an end date when saved, and stops applying after it', () => {
  it(`the default window is ${RULE_SUNSET_DEFAULT_DAYS} days from the save, stored as meta.ends_at`, () => {
    expect(RULE_SUNSET_DEFAULT_DAYS).toBe(30)
    const uid = rule('Retry flaky deploys once', BOT, { why: 'The registry times out about once a week.' })
    const meta = withMemoryReader('alpha', d => JSON.parse((d.prepare('SELECT meta FROM events WHERE uid = ?').get(uid) as { meta: string }).meta), {})
    expect(meta).toMatchObject({ author: 'bot', why: 'The registry times out about once a week.', ends_at: iso(T0 + 30 * DAY) })
    expect('last_confirmed' in meta).toBe(false) // no person confirmed it
    expect(find(at(T0).effective, uid)).toMatchObject({ status: 'effective', ends_at: iso(T0 + 30 * DAY), renewed_by: null })
  })

  it('the window comes from the one admin setting, read at the save', () => {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(RULE_SUNSET_DAYS_SETTING, '7')
    const uid = rule('Use the staging key for demos', SYSTEM, { why: 'The live key is rate limited.' })
    expect(find(at(T0).effective, uid)!.ends_at).toBe(iso(T0 + 7 * DAY))
    // Junk in the setting is the default, never "no end".
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run('forever', RULE_SUNSET_DAYS_SETTING)
    expect(rules.ruleSunsetDays(db)).toBe(30)
  })

  it('after the end date it is out of the effective set and still in the history, with its row untouched', () => {
    const uid = rule('Retry flaky deploys once', BOT, { why: 'The registry times out about once a week.' })
    const before = withMemoryReader('alpha', d => d.prepare('SELECT * FROM events WHERE uid = ?').get(uid), null)
    expect(find(at(T0 + 29 * DAY).effective, uid)).toBeTruthy()
    const later = at(T0 + 31 * DAY)
    expect(find(later.effective, uid)).toBeUndefined()
    expect(find(later.history, uid)).toMatchObject({ status: 'ended', author: 'bot', why: 'The registry times out about once a week.', ends_at: iso(T0 + 30 * DAY) })
    // Nothing was deleted or rewritten.
    expect(withMemoryReader('alpha', d => d.prepare('SELECT * FROM events WHERE uid = ?').get(uid), null)).toEqual(before)
    expect(withMemoryReader('alpha', d => (d.prepare("SELECT COUNT(*) AS n FROM events WHERE kind LIKE 'rule.%'").get() as { n: number }).n, 0)).toBe(1)
  })

  it('an ended bot rule no longer overrules or replaces anything: ranking is unchanged while it lives', () => {
    const owner = rule('Deploys need a green CI run', OWNER, { subject: 'deploys' })
    const bot = rule('Deploy on a yellow run when urgent', BOT, { subject: 'deploys', why: 'One hotfix was held up.' })
    // While it lives the owner rule still wins (owner > bot), exactly as before.
    expect(find(at(T0).effective, owner)).toBeTruthy()
    expect(find(at(T0).history, bot)).toMatchObject({ status: 'overruled' })
    expect(find(at(T0 + 31 * DAY).history, bot)).toMatchObject({ status: 'ended' })
    expect(find(at(T0 + 31 * DAY).effective, owner)).toBeTruthy()
  })
})

describe('a rule a person wrote never ends', () => {
  it('an owner-typed rule is still in force years later', () => {
    const uid = rule('Never merge on Fridays', OWNER, { why: 'Nobody watches alerts at the weekend.' })
    expect(find(at(T0 + 3650 * DAY).effective, uid)).toMatchObject({ status: 'effective', author: 'owner', ends_at: null })
  })

  it('a rule saved as an admin in the browser (the PR 1264 Accept shape) never ends, even if a caller passes an end date', () => {
    const uid = rule('Changelog line on every PR', ADMIN_BROWSER, { why: 'Clients read it.', ends_at: iso(T0 + DAY) })
    const meta = withMemoryReader('alpha', d => JSON.parse((d.prepare('SELECT meta FROM events WHERE uid = ?').get(uid) as { meta: string }).meta), {})
    expect(meta).toMatchObject({ author: 'owner', author_basis: 'owner_click' })
    expect('ends_at' in meta).toBe(false)
    expect(find(at(T0 + 3650 * DAY).effective, uid)).toMatchObject({ status: 'effective', author: 'owner', ends_at: null })
  })

  it('a member rule never ends; revisit_due stays a flag only', () => {
    const uid = rule('Screenshots on every PR', MEMBER_BROWSER, { why: 'Reviewers cannot run the app.', revisit: '2026-12-05' })
    expect(find(at(T0 + 400 * DAY).effective, uid)).toMatchObject({ status: 'effective', author: 'member', revisit_due: true, ends_at: null })
  })
})

describe('renewal: a person in the browser only', () => {
  it('a person renews an ended bot rule: it applies again, keeps its author, and shows who renewed it', () => {
    const uid = rule('Retry flaky deploys once', BOT, { why: 'The registry times out about once a week.' })
    const t = T0 + 40 * DAY
    expect(find(at(t).effective, uid)).toBeUndefined()
    const out = rules.renewRule(db, 'alpha', uid, MEMBER_BROWSER, { now: t })
    expect(out).toMatchObject({ errors: 0, written: 1, ends_at: iso(t + 30 * DAY) })
    expect(find(at(t + DAY).effective, uid)).toMatchObject({
      status: 'effective', author: 'bot', rank: 3, actor: 'bot:operation-kit-dev',
      ends_at: iso(t + 30 * DAY), last_confirmed: iso(t), renewed_by: 'user:dana',
    })
    // The renewal is its own row; the rule's row is the one written at the start.
    expect(at(t + DAY).history.find(v => v.action === 'renew')).toMatchObject({ status: 'applied', actor: 'user:dana' })
    // …and it ends again when the new window passes.
    expect(find(at(t + 31 * DAY).history, uid)).toMatchObject({ status: 'ended', renewed_by: 'user:dana' })
  })

  it('a bot, a worker, an agent key, a relayed message and the system cannot renew a rule, their own or another\'s', () => {
    const own = rule('Retry flaky deploys once', BOT, { why: 'The registry times out.' })
    const other = rule('Use the staging key for demos', SYSTEM, { why: 'The live key is rate limited.' })
    const notBrowser = { kind: 'user' as const, userId: OWNER_ID, browser: false } // a person's key, not their browser
    for (const by of [BOT, WORKER, SYSTEM, AGENT_KEY, AGENT_RELAY, notBrowser, { kind: 'decision' as const, username: 'operator' }, OWNER] as By[]) {
      for (const uid of [own, other]) {
        expect(() => rules.renewRule(db, 'alpha', uid, by, { now: T0 + 40 * DAY })).toThrow(/only a person signed in to the app/)
      }
    }
    expect(find(at(T0 + 41 * DAY).history, own)).toMatchObject({ status: 'ended', renewed_by: null })
    expect(find(at(T0 + 41 * DAY).history, other)).toMatchObject({ status: 'ended', renewed_by: null })
  })

  it('a renewal row a bot forges straight into the log is ignored by the resolver', () => {
    const uid = rule('Retry flaky deploys once', BOT, { why: 'The registry times out.' })
    appendEvents({ kind: 'workspace', workspace: 'alpha' }, [{
      uid: 'forged:renewal', occurred_at: iso(T0 + 10 * DAY), kind: 'rule.renewed', actor_type: 'bot', actor: 'bot:operation-kit-dev',
      title: 'Rule renewed', body: 'Retry flaky deploys once', raw_ref: 'test:forged',
      meta: { source_kind: 'rule', scope: 'workspace', author: 'owner', author_basis: 'owner_click', renews_uid: uid, ends_at: iso(T0 + 900 * DAY) },
    }])
    const later = at(T0 + 31 * DAY)
    expect(find(later.history, uid)).toMatchObject({ status: 'ended', ends_at: iso(T0 + 30 * DAY), renewed_by: null })
    expect(later.history.find(v => v.uid === 'forged:renewal')).toMatchObject({ status: 'overruled' })
  })

  it("a person's rule has nothing to renew", () => {
    const uid = rule('Never merge on Fridays', OWNER)
    expect(() => rules.renewRule(db, 'alpha', uid, ADMIN_BROWSER, { now: T0 })).toThrow(/does not end/)
    expect(() => rules.renewRule(db, 'alpha', 'no:such:rule', ADMIN_BROWSER, { now: T0 })).toThrow(/no rule/)
  })
})

describe('a caution written on a card stays on that card', () => {
  it('a worker rule saved as "workspace" is scoped to its card and never shows as a workspace rule', () => {
    const uid = rule('Do not touch the billing migration', WORKER, { why: 'It failed half way on this card.', card_id: card, scope: 'workspace' })
    // Workspace-wide (another card, a bot chat): absent from the effective set AND the history.
    expect(find(at(T0).effective, uid)).toBeUndefined()
    expect(find(at(T0).history, uid)).toBeUndefined()
    expect(find(at(T0, { card: card + 1 }).effective, uid)).toBeUndefined()
    // On its own card it applies.
    expect(find(at(T0, { card }).effective, uid)).toMatchObject({ scope: `card:${card}`, author: 'worker', card_id: card })
  })

  it('a worker rule with no card is refused; a bot rule written about a card is scoped to it too', () => {
    expect(() => rule('Always skip the linter', WORKER, { why: 'It was slow once.' })).toThrow(/stays on its card/)
    const uid = rule('Ask before renaming tables', BOT, { why: 'A rename broke this card.', card_id: card })
    expect(find(at(T0).effective, uid)).toBeUndefined()
    expect(find(at(T0, { card }).effective, uid)).toMatchObject({ scope: `card:${card}` })
  })

  it('a person approving it as a standing rule makes it a workspace rule that does not end', () => {
    const caution = rule('Do not touch the billing migration', WORKER, { why: 'It failed half way on this card.', card_id: card })
    const approved = rule('Do not touch the billing migration', ADMIN_BROWSER, { why: 'Approved from card caution.', meta: { approved_from_uid: caution } })
    expect(find(at(T0 + 400 * DAY).effective, approved)).toMatchObject({ scope: 'workspace', author: 'owner', ends_at: null })
  })
})

describe('a bot rule saved before this change (no end date of its own)', () => {
  const legacy = () => {
    seq++
    const uid = `legacy:${seq}`
    // As the log held it before obj 904956: built directly, no why, no ends_at.
    appendEvents({ kind: 'workspace', workspace: 'alpha' }, [rules.buildRuleEvent(
      { uid, occurred_at: '2026-06-01T09:00:00.000Z', text: 'Prefer squash merges', raw_ref: 'test:legacy' },
      rules.ruleAuthorship(db, BOT),
    )])
    return uid
  }

  it('gets the window counted from the deploy of the change, never a past date, and is not ended silently', () => {
    const uid = legacy()
    const deployed = db.prepare('SELECT value FROM settings WHERE key = ?').get(RULE_SUNSET_STARTED_SETTING) as { value: string }
    expect(Date.parse(deployed.value)).toBeGreaterThan(Date.parse('2026-06-01T09:00:00Z')) // written once, at the first start with this change
    const endsAt = rules.legacyRuleEndsAt(db)!
    expect(Date.parse(endsAt)).toBe(Date.parse(deployed.value) + 30 * DAY)
    // Six months old, yet still in force right after the deploy…
    expect(find(rules.effectiveRules('alpha', {}, { now: Date.parse(deployed.value) + DAY }).effective, uid)).toMatchObject({ status: 'effective', ends_at: endsAt })
    // …and ended once the window from the deploy has passed.
    expect(find(rules.effectiveRules('alpha', {}, { now: Date.parse(deployed.value) + 31 * DAY }).history, uid)).toMatchObject({ status: 'ended' })
  })

  it('with no deploy marker it does not end (the pure resolver invents nothing)', () => {
    const uid = legacy()
    const rows = withMemoryReader('alpha', d => d.prepare("SELECT * FROM events WHERE kind LIKE 'rule.%'").all(), []) as Parameters<typeof rules.resolveRuleSet>[0]
    expect(find(rules.resolveRuleSet(rows, {}, { now: T0 + 3650 * DAY, legacyEndsAt: null }).effective, uid)).toMatchObject({ status: 'effective', ends_at: null })
  })
})
