import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import os from 'os'
import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'
import Database from 'better-sqlite3'

// obj 902485 (audit F21): customer repos, dev-feedback integrations, routines and
// bridge instances moved out of db/ and services/ into the operator-only seed.
// A fresh install seeds NONE of them — even when workspaces with the original
// operator's slugs exist — and an operator seed file seeds exactly what it lists.
const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-operator-seed-'))
const TMP_DB = path.join(TMP, 'cc.db')
const SEED_FILE = path.join(TMP, 'seed.operator.json')

let mod: typeof import('./index.js')
let seedMod: typeof import('./operator-seed.js')
let db: Database.Database
let prevSeed: string | undefined

const count = (sql: string, ...args: unknown[]): number =>
  (db.prepare(sql).get(...args) as { n: number }).n

beforeAll(async () => {
  process.env.DB_PATH = TMP_DB
  prevSeed = process.env.SEED_OPERATOR_PATH
  process.env.SEED_OPERATOR_PATH = 'none'
  mod = await import('./index.js')
  seedMod = await import('./operator-seed.js')
  mod.initDb()
  db = mod.getDb()
})

afterAll(() => {
  if (prevSeed === undefined) delete process.env.SEED_OPERATOR_PATH
  else process.env.SEED_OPERATOR_PATH = prevSeed
  try { db.close() } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true })
})

describe('fresh DB with no operator seed', () => {
  it('seeds 0 customer repo rows, 0 dev integrations and 0 operator routines', () => {
    expect(count('SELECT COUNT(*) AS n FROM workspace_repos')).toBe(0)
    expect(count("SELECT COUNT(*) AS n FROM workspace_integrations WHERE kind = 'development'")).toBe(0)
    expect(count("SELECT COUNT(*) AS n FROM routines WHERE name IN ('morning-briefing', 'docs-breathe', 'board-hygiene')")).toBe(0)
  })

  it('still seeds nothing once workspaces named like the old customer platforms exist', () => {
    const ins = db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES (?, ?)")
    for (const slug of ['example', 'example-project', 'example2']) ins.run(slug, slug)
    mod.initDb()
    mod.initDb()
    expect(count('SELECT COUNT(*) AS n FROM workspace_repos')).toBe(0)
    expect(count("SELECT COUNT(*) AS n FROM workspace_integrations WHERE kind = 'development'")).toBe(0)
    expect(count("SELECT COUNT(*) AS n FROM routines WHERE name IN ('morning-briefing', 'docs-breathe', 'board-hygiene')")).toBe(0)
  })

  it('the dev-feedback bridge has no instances', async () => {
    const { devFeedbackInstances } = await import('../services/dev-feedback-bridge.js')
    expect(devFeedbackInstances()).toEqual([])
  })
})

describe('an operator seed file seeds exactly what it lists', () => {
  const seed = {
    workspace_repos: [
      { workspace: 'acme', name: 'acme-app', github: 'your-org/acme-app', repo_path: '${PROJECTS_DIR}/acme-app', stack: ['react'] },
      { workspace: 'missing-ws', name: 'ghost', github: 'x/ghost', repo_path: '/tmp/ghost', stack: [] },
    ],
    development_integrations: [
      { workspace: 'acme', status: 'connected', config: { enabled: true, ingest_token_hash: '' } },
    ],
    routines: [
      { name: 'acme-owned', cron_expr: '1 2 * * *', enabled: 1, resync_template: true, template: { title: 'Owned', description: 'v1' } },
      { name: 'acme-once', cron_expr: '3 4 * * *', template: { title: 'Once', description: 'first' } },
    ],
    dev_feedback_instances: [
      { workspace: 'acme', project: 'acme-app', baseUrlEnv: 'ACME_URL', pendingPath: '/p', syncPath: '/s', secretEnv: 'ACME_SECRET', statusPushIncludesId: true },
    ],
  }

  beforeAll(() => {
    db.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('acme', 'Acme')").run()
    fs.writeFileSync(SEED_FILE, JSON.stringify(seed))
    process.env.SEED_OPERATOR_PATH = SEED_FILE
    mod.initDb()
  })

  afterAll(() => { process.env.SEED_OPERATOR_PATH = 'none' })

  it('seeds repos and integrations only into existing workspaces, with tokens expanded', async () => {
    const { PROJECTS_DIR } = await import('../config.js')
    const repos = db.prepare('SELECT workspace, name, repo_path FROM workspace_repos ORDER BY id').all()
    expect(repos).toEqual([{ workspace: 'acme', name: 'acme-app', repo_path: `${PROJECTS_DIR}/acme-app` }])
    expect(count("SELECT COUNT(*) AS n FROM workspace_integrations WHERE kind = 'development' AND workspace = 'acme'")).toBe(1)
  })

  it('is idempotent across boots', () => {
    mod.initDb()
    mod.initDb()
    expect(count('SELECT COUNT(*) AS n FROM workspace_repos')).toBe(1)
    expect(count("SELECT COUNT(*) AS n FROM routines WHERE name LIKE 'acme-%'")).toBe(2)
  })

  it('resync_template restores a stale template and never flips enabled; others are insert-once', () => {
    db.prepare("UPDATE routines SET objective_template = ?, enabled = 0 WHERE name = 'acme-owned'").run('{"description":"stale"}')
    db.prepare("UPDATE routines SET objective_template = ? WHERE name = 'acme-once'").run('{"description":"edited by admin"}')
    mod.initDb()
    const owned = db.prepare("SELECT objective_template, enabled FROM routines WHERE name = 'acme-owned'").get() as { objective_template: string; enabled: number }
    expect(JSON.parse(owned.objective_template).description).toBe('v1')
    expect(owned.enabled).toBe(0)
    const once = db.prepare("SELECT objective_template, enabled FROM routines WHERE name = 'acme-once'").get() as { objective_template: string; enabled: number }
    expect(JSON.parse(once.objective_template).description).toBe('edited by admin')
    expect(once.enabled).toBe(0)
  })

  it('the bridge reads its instances from the seed', async () => {
    const { devFeedbackInstances } = await import('../services/dev-feedback-bridge.js')
    expect(devFeedbackInstances().map((i) => [i.workspace, i.agentContext, i.statusPushIncludesId])).toEqual([['acme', 'cto', true]])
  })
})

describe('loader', () => {
  it('SEED_OPERATOR_PATH=none / empty / a missing file means no seed', () => {
    expect(seedMod.resolveOperatorSeedPath({ SEED_OPERATOR_PATH: 'none' })).toBeNull()
    expect(seedMod.resolveOperatorSeedPath({ SEED_OPERATOR_PATH: '' })).toBeNull()
    expect(seedMod.resolveOperatorSeedPath({ SEED_OPERATOR_PATH: path.join(TMP, 'nope.json') })).toBeNull()
    expect(seedMod.loadOperatorSeed({ SEED_OPERATOR_PATH: 'none' })).toEqual(seedMod.EMPTY_OPERATOR_SEED)
  })

  it('invalid JSON is ignored, not thrown', () => {
    const bad = path.join(TMP, 'bad.json')
    fs.writeFileSync(bad, '{not json')
    expect(seedMod.loadOperatorSeed({ SEED_OPERATOR_PATH: bad })).toEqual(seedMod.EMPTY_OPERATOR_SEED)
  })

  it('drops incomplete rows and keeps the rest', () => {
    const parsed = seedMod.parseOperatorSeed({
      workspace_repos: [{ workspace: 'a' }, { workspace: 'a', name: 'r' }],
      development_integrations: [{ workspace: 'a' }],
      routines: [{ name: 'x', cron_expr: '* * * * *' }],
      dev_feedback_instances: [{ workspace: 'a', project: 'p' }],
    })
    expect(parsed.workspace_repos).toEqual([{ workspace: 'a', name: 'r', github: '', repo_path: '', stack: [] }])
    expect(parsed.development_integrations).toEqual([])
    expect(parsed.routines).toEqual([])
    expect(parsed.dev_feedback_instances).toEqual([])
  })

  it('the committed example documents every section and is never auto-loaded', () => {
    const example = path.join(SERVER_ROOT, 'seed.operator.example.json')
    const parsed = seedMod.parseOperatorSeed(JSON.parse(fs.readFileSync(example, 'utf-8')))
    expect(parsed.workspace_repos.length).toBeGreaterThan(0)
    expect(parsed.development_integrations.length).toBeGreaterThan(0)
    expect(parsed.routines.length).toBeGreaterThan(0)
    expect(parsed.dev_feedback_instances.length).toBeGreaterThan(0)
    expect(seedMod.resolveOperatorSeedPath({})).not.toBe(example)
  })

  it.skipIf(!fs.existsSync(path.join(SERVER_ROOT, 'seed.operator.json')))(
    'the private operator seed parses with no dropped rows',
    () => {
      const raw = JSON.parse(fs.readFileSync(path.join(SERVER_ROOT, 'seed.operator.json'), 'utf-8'))
      const parsed = seedMod.parseOperatorSeed(raw)
      for (const key of ['workspace_repos', 'development_integrations', 'routines', 'dev_feedback_instances'] as const) {
        expect(parsed[key].length, key).toBe((raw[key] ?? []).length)
      }
    },
  )
})
