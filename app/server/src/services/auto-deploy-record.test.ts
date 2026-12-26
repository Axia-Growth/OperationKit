/**
 * obj 904895 — the merged-PR webhook auto-deploy writes a `dev_ops_deploys`
 * record like every other deploy path, instead of only logging.
 *
 * `recordingSpawnDeploy` is the `spawnDeploy` override passed to the existing,
 * unchanged `triggerAutoDeploy`: it is only reached once triggerAutoDeploy has
 * already decided to spawn (script present, debounce passed), so a debounced or
 * script-missing call writes nothing. `settleAutoDeploys` turns a finished
 * self-deploy.sh run into deployed / unchanged / rolled_back / failed.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-auto-deploy-record-'))
process.env.DB_PATH = path.join(TMP, 'db.sqlite')
process.env.HARNESS_REPO = 'your-org/operationkit'

const { initDb, getDb } = await import('../db/index.js')
const {
  triggerAutoDeploy,
  recordingSpawnDeploy,
  insertAutoDeployRecord,
  autoDeployDetail,
  settleAutoDeploys,
  recordAutoDeploySkip,
  autoDeploySkipDetail,
  autoDeploySkipReason,
  AUTO_DEPLOY_BOT_SLUG,
} = await import('./auto-deploy.js')

beforeAll(() => {
  if (fs.existsSync(process.env.DB_PATH as string)) fs.unlinkSync(process.env.DB_PATH as string)
  initDb()
})

afterAll(() => {
  try { getDb().close() } catch { /* noop */ }
  for (const s of ['', '-wal', '-shm']) {
    const f = `${process.env.DB_PATH}${s}`
    if (fs.existsSync(f)) fs.unlinkSync(f)
  }
})

beforeEach(() => {
  getDb().prepare('DELETE FROM dev_ops_deploys').run()
})

function latestAutoDeployRow(): Record<string, unknown> | undefined {
  return getDb().prepare('SELECT * FROM dev_ops_deploys WHERE bot_slug = ? ORDER BY id DESC LIMIT 1').get(AUTO_DEPLOY_BOT_SLUG) as Record<string, unknown> | undefined
}

function rowCount(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM dev_ops_deploys WHERE bot_slug = ?').get(AUTO_DEPLOY_BOT_SLUG) as { n: number }).n
}

describe('autoDeployDetail', () => {
  it('names the source and the PR', () => {
    expect(autoDeployDetail({ prNumber: 42, reason: 'PR #42 merged to main' })).toBe(
      'source: auto (PR merged); PR #42 merged to main. PR #42 merged to main',
    )
  })
  it('falls back to "a merge" with no PR number', () => {
    expect(autoDeployDetail({ prNumber: null, reason: 'x' })).toContain('a merge merged to main')
  })
})

describe('insertAutoDeployRecord', () => {
  it('writes one started row with the PR, the commits and the reason, in the shared dev_ops_deploys table', () => {
    const id = insertAutoDeployRecord(getDb(), { prNumber: 7, fromSha: 'aaa1111', toSha: 'bbb2222', reason: 'PR #7 merged to main' })
    const row = getDb().prepare('SELECT * FROM dev_ops_deploys WHERE id = ?').get(id) as Record<string, unknown>
    expect(row.bot_slug).toBe(AUTO_DEPLOY_BOT_SLUG)
    expect(row.status).toBe('started')
    expect(row.from_sha).toBe('aaa1111')
    expect(row.to_sha).toBe('bbb2222')
    expect(String(row.detail)).toContain('PR #7')
    expect(String(row.detail)).toContain('auto (PR merged)')
  })
})

describe('triggerAutoDeploy + recordingSpawnDeploy — writes the record exactly when a deploy really starts', () => {
  let dir: string
  let script: string
  let lock: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(TMP, 'deploy-'))
    script = path.join(dir, 'self-deploy.sh')
    lock = path.join(dir, 'auto-deploy.lock')
  })

  it('a triggered auto-deploy writes the started row with the PR number and commit', () => {
    fs.writeFileSync(script, '#!/bin/bash\nexit 0\n')
    const r = triggerAutoDeploy('PR #99 merged to main', Date.now(), {
      scriptPath: script,
      lockPath: lock,
      repoDir: dir,
      spawnDeploy: recordingSpawnDeploy({
        db: getDb(),
        prNumber: 99,
        toSha: 'deadbeef0000',
        reason: 'PR #99 merged to main',
        gitHead: () => 'c0ffee000000', // the checkout's HEAD before the deploy
      }),
    })
    expect(r).toMatchObject({ triggered: true, reason: 'triggered' })
    const row = latestAutoDeployRow()
    expect(row).toMatchObject({ bot_slug: AUTO_DEPLOY_BOT_SLUG, status: 'started', from_sha: 'c0ffee000000', to_sha: 'deadbeef0000' })
    expect(String(row?.detail)).toContain('PR #99')
  })

  it('a debounced (skipped) auto-deploy writes NO record', () => {
    fs.writeFileSync(script, '#!/bin/bash\nexit 0\n')
    fs.writeFileSync(lock, 'x') // a fresh lock → debounced
    const before = rowCount()
    const r = triggerAutoDeploy('PR #100 merged to main', Date.now(), {
      scriptPath: script,
      lockPath: lock,
      repoDir: dir,
      spawnDeploy: recordingSpawnDeploy({ db: getDb(), prNumber: 100, toSha: 'x', reason: 'x' }),
    })
    expect(r.reason).toBe('debounced')
    expect(rowCount()).toBe(before)
  })

  it('a script-missing auto-deploy (the gate the webhook never reaches for a grant-merge skip) writes NO record either', () => {
    const before = rowCount()
    const r = triggerAutoDeploy('PR #101 merged to main', Date.now(), {
      scriptPath: script, // never written → ENOENT
      lockPath: lock,
      repoDir: dir,
      spawnDeploy: recordingSpawnDeploy({ db: getDb(), prNumber: 101, toSha: 'x', reason: 'x' }),
    })
    expect(r.reason).toBe('script-missing')
    expect(rowCount()).toBe(before)
  })

  it('a db failure while recording means no spawn-success claim and no half-written row', () => {
    const brokenDb = { prepare: () => { throw new Error('database is locked') } } as unknown as ReturnType<typeof getDb>
    fs.writeFileSync(script, '#!/bin/bash\nexit 0\n')
    const before = rowCount()
    const r = triggerAutoDeploy('PR #102 merged to main', Date.now(), {
      scriptPath: script,
      lockPath: lock,
      repoDir: dir,
      spawnDeploy: recordingSpawnDeploy({ db: brokenDb, prNumber: 102, toSha: 'x', reason: 'x', gitHead: () => 'y' }),
    })
    expect(r.reason).toBe('spawn-error')
    expect(r.detail).toMatch(/database is locked/)
    expect(rowCount()).toBe(before) // the real db is untouched
  })
})

describe('settleAutoDeploys — deployed / unchanged / failed / rolled_back, with a plain reason', () => {
  it('exit 0 and the checkout at the expected commit → deployed', () => {
    const id = insertAutoDeployRecord(getDb(), { prNumber: 1, fromSha: 'old111', toSha: 'new222', reason: 'x' })
    const dir = fs.mkdtempSync(path.join(TMP, 'settle-'))
    fs.writeFileSync(path.join(dir, `${id}.exit`), '0')
    fs.writeFileSync(path.join(dir, `${id}.log`), 'deploy ok\n')
    const settled = settleAutoDeploys(getDb(), Date.now, { dir, gitHead: () => 'new222' })
    expect(settled).toContain(id)
    const row = getDb().prepare('SELECT status, detail FROM dev_ops_deploys WHERE id = ?').get(id) as Record<string, unknown>
    expect(row.status).toBe('deployed')
    expect(String(row.detail)).toContain('new222'.slice(0, 12))
  })

  it('exit 0 but from === to (debounced into a no-op) → unchanged, never "deployed"', () => {
    const id = insertAutoDeployRecord(getDb(), { prNumber: 2, fromSha: 'same333', toSha: 'same333', reason: 'x' })
    const dir = fs.mkdtempSync(path.join(TMP, 'settle-'))
    fs.writeFileSync(path.join(dir, `${id}.exit`), '0')
    fs.writeFileSync(path.join(dir, `${id}.log`), 'deploy ok, nothing new\n')
    settleAutoDeploys(getDb(), Date.now, { dir, gitHead: () => 'same333' })
    const row = getDb().prepare('SELECT status FROM dev_ops_deploys WHERE id = ?').get(id) as Record<string, unknown>
    expect(row.status).toBe('unchanged')
  })

  it('a non-zero exit (e.g. the health-gate found the server down, no rollback marker) → failed, with the exit code as the reason', () => {
    const id = insertAutoDeployRecord(getDb(), { prNumber: 3, fromSha: 'a', toSha: 'b', reason: 'x' })
    const dir = fs.mkdtempSync(path.join(TMP, 'settle-'))
    fs.writeFileSync(path.join(dir, `${id}.exit`), '7')
    fs.writeFileSync(path.join(dir, `${id}.log`), 'something went wrong\n')
    settleAutoDeploys(getDb(), Date.now, { dir, gitHead: () => 'b' })
    const row = getDb().prepare('SELECT status, detail FROM dev_ops_deploys WHERE id = ?').get(id) as Record<string, unknown>
    expect(row.status).toBe('failed')
    expect(String(row.detail)).toMatch(/exit code 7/)
  })

  it('a rollback marker in the log → rolled_back, nothing from it live', () => {
    const id = insertAutoDeployRecord(getDb(), { prNumber: 4, fromSha: 'good444', toSha: 'bad555', reason: 'x' })
    const dir = fs.mkdtempSync(path.join(TMP, 'settle-'))
    fs.writeFileSync(path.join(dir, `${id}.exit`), '1')
    fs.writeFileSync(path.join(dir, `${id}.log`), 'HEALTH-GATE FAILED\nDeploy FAILED its health-gate and was AUTO-ROLLED-BACK to good444; the server RECOVERED.\n')
    settleAutoDeploys(getDb(), Date.now, { dir, gitHead: () => 'good444' })
    const row = getDb().prepare('SELECT status, detail FROM dev_ops_deploys WHERE id = ?').get(id) as Record<string, unknown>
    expect(row.status).toBe('rolled_back')
    expect(String(row.detail)).toContain('good444'.slice(0, 12))
  })

  it('no exit file yet, within the timeout → left started (nothing settled)', () => {
    const id = insertAutoDeployRecord(getDb(), { prNumber: 5, fromSha: 'a', toSha: 'b', reason: 'x' })
    const dir = fs.mkdtempSync(path.join(TMP, 'settle-'))
    const settled = settleAutoDeploys(getDb(), Date.now, { dir, gitHead: () => 'b' })
    expect(settled).not.toContain(id)
    const row = getDb().prepare('SELECT status FROM dev_ops_deploys WHERE id = ?').get(id) as Record<string, unknown>
    expect(row.status).toBe('started')
  })

  it('no exit file after the timeout → failed, "no result" reason (reconciler backstop)', () => {
    const id = insertAutoDeployRecord(getDb(), { prNumber: 6, fromSha: 'a', toSha: 'b', reason: 'x' })
    getDb().prepare("UPDATE dev_ops_deploys SET created_at = datetime('now', '-30 minutes') WHERE id = ?").run(id)
    const dir = fs.mkdtempSync(path.join(TMP, 'settle-'))
    const settled = settleAutoDeploys(getDb(), Date.now, { dir, gitHead: () => 'b' })
    expect(settled).toContain(id)
    const row = getDb().prepare('SELECT status, detail FROM dev_ops_deploys WHERE id = ?').get(id) as Record<string, unknown>
    expect(row.status).toBe('failed')
    expect(String(row.detail)).toMatch(/No result/)
  })

  it('does not touch another bot_slug\'s started row (e.g. a delivery-loop deploy)', () => {
    const id = Number(getDb().prepare("INSERT INTO dev_ops_deploys (bot_slug, status) VALUES ('delivery-loop', 'started')").run().lastInsertRowid)
    const dir = fs.mkdtempSync(path.join(TMP, 'settle-'))
    fs.writeFileSync(path.join(dir, `${id}.exit`), '0')
    const settled = settleAutoDeploys(getDb(), Date.now, { dir, gitHead: () => 'z' })
    expect(settled).not.toContain(id)
    const row = getDb().prepare('SELECT status FROM dev_ops_deploys WHERE id = ?').get(id) as Record<string, unknown>
    expect(row.status).toBe('started')
  })
})

describe('obj 905025 — the skipped record', () => {
  it('detail names the source, the PR number and the reason', () => {
    expect(autoDeploySkipDetail({ prNumber: 1285, reason: 'auto-deploy is switched off on this server (dry run).' })).toBe(
      'source: auto (PR merged); PR #1285. Not deployed: auto-deploy is switched off on this server (dry run).',
    )
  })

  it('recordAutoDeploySkip writes ONE finished row: slug auto-deploy, status skipped, the merge commit, the reason', () => {
    const id = recordAutoDeploySkip(getDb(), { prNumber: 1285, toSha: 'ab9254bc77fd', reason: 'the deploy script was not found.' })
    expect(id).toBeGreaterThan(0)
    expect(rowCount()).toBe(1)
    const row = latestAutoDeployRow()!
    expect(row).toMatchObject({ id, bot_slug: 'auto-deploy', status: 'skipped', to_sha: 'ab9254bc77fd', from_sha: null })
    expect(row.detail).toBe('source: auto (PR merged); PR #1285. Not deployed: the deploy script was not found.')
    expect(row.finished_at).toBeTruthy()
  })

  it('the same merge and reason is not written twice; another reason or another commit is', () => {
    const input = { prNumber: 7, toSha: 'aaa', reason: 'debounced.' }
    expect(recordAutoDeploySkip(getDb(), input)).toBeGreaterThan(0)
    expect(recordAutoDeploySkip(getDb(), input)).toBeNull()
    expect(rowCount()).toBe(1)
    expect(recordAutoDeploySkip(getDb(), { ...input, reason: 'switch off.' })).toBeGreaterThan(0)
    expect(recordAutoDeploySkip(getDb(), { ...input, toSha: 'bbb' })).toBeGreaterThan(0)
    expect(rowCount()).toBe(3)
  })

  it('never throws: an unwritable table is logged and returns null', () => {
    const db = getDb()
    db.exec('ALTER TABLE dev_ops_deploys RENAME TO dev_ops_deploys_hidden')
    const orig = console.error
    const errors: string[] = []
    console.error = (...a: unknown[]) => { errors.push(a.map(String).join(' ')) }
    try {
      expect(recordAutoDeploySkip(db, { prNumber: 1, toSha: 'a', reason: 'x' })).toBeNull()
    } finally {
      console.error = orig
      db.exec('ALTER TABLE dev_ops_deploys_hidden RENAME TO dev_ops_deploys')
    }
    expect(errors.join('\n')).toMatch(/could not write the skipped deploy record/)
  })

  it('autoDeploySkipReason: null for a started deploy, plain words for each real triggerAutoDeploy ending', () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'reason-'))
    const script = path.join(dir, 'self-deploy.sh')
    fs.writeFileSync(script, '#!/bin/bash\nexit 0\n')
    const lock = path.join(dir, 'lock')
    const run = (o: Parameters<typeof triggerAutoDeploy>[2]) => triggerAutoDeploy('PR #1 merged to main', Date.now(), { scriptPath: script, lockPath: lock, repoDir: dir, spawnDeploy: () => {}, ...o })

    expect(autoDeploySkipReason(run({ scriptPath: path.join(dir, 'missing.sh') }))).toMatch(/^the deploy script was not found at the expected path: .*missing\.sh does not exist/)
    expect(autoDeploySkipReason(run({ lockPath: path.join(script, 'lock') }))).toMatch(/^the deploy lock could not be read: /)
    expect(autoDeploySkipReason(run({ lockPath: path.join(dir, 'no-dir', 'lock') }))).toMatch(/^the deploy lock could not be written, so the debounce could not hold: /)
    expect(autoDeploySkipReason(run({ spawnDeploy: () => { throw new Error('bash is gone') } }))).toMatch(/^the deploy could not be started, and it failed before a deploy record was written: bash is gone/)
    // The failed start above wrote the lock, so the next one is debounced.
    expect(autoDeploySkipReason(run({}))).toMatch(/^another deploy wrote the shared deploy lock less than 180 seconds ago/)
    fs.rmSync(lock)
    expect(autoDeploySkipReason(run({}))).toBeNull()
    // triggerAutoDeploy itself still writes no row (the webhook writes the skipped record from its result).
    expect(rowCount()).toBe(0)
  })

  it('settleAutoDeploys leaves a skipped row alone: it is finished, never "no result after 20 minutes"', () => {
    const id = recordAutoDeploySkip(getDb(), { prNumber: 9, toSha: 'c', reason: 'switch off.' })!
    getDb().prepare("UPDATE dev_ops_deploys SET created_at = datetime('now', '-2 hours') WHERE id = ?").run(id)
    const dir = fs.mkdtempSync(path.join(TMP, 'settle-'))
    fs.writeFileSync(path.join(dir, `${id}.exit`), '1')
    expect(settleAutoDeploys(getDb(), Date.now, { dir, gitHead: () => 'z' })).toEqual([])
    expect(latestAutoDeployRow()).toMatchObject({ id, status: 'skipped' })
    expect(String(latestAutoDeployRow()!.detail)).toContain('switch off.')
  })
})
