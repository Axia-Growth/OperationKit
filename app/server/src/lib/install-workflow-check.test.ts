// install/workflow-check.sh (public issue #146, obj 901745) — the server side.
//
// 1. The card the check files (built by install/workflow-check-lib.sh, in bash,
//    exactly as the script builds it) goes through the board's REAL routing: it
//    may start straight from planning (no Approve click) and, with no pull
//    request, still ends in AI review. A plain task would skip the reviewer —
//    that is why the old install check never exercised it.
// 2. The test workspace + access key helper (scripts/install-workflow-check.ts)
//    creates exactly one workspace-limited key and removes everything again,
//    twice in a row, and refuses to touch anything that is not its own.
// 3. The sample PDF is readable by the app's own PDF reader and says 48 hours.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

const TMP_DB = path.join(os.tmpdir(), `cc-install-workflow-check-test-${process.pid}-${Date.now()}.db`)
const TMP_KB = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-wfc-kb-'))
process.env.DB_PATH = TMP_DB
process.env.KNOWLEDGE_BASE_DIR = TMP_KB
vi.mock('node-pty', () => ({ spawn: vi.fn() }))

const { initDb, getDb } = await import('../db/index.js')
const { resolveAgentKey } = await import('./agent-keys.js')
const { getWorkspace } = await import('../services/workspaces.js')
const { decideWorkerEndRoute } = await import('../services/poller-decisions.js')
const { isTransitionAllowed } = await import('@operationkit/shared')
const { extractDocument } = await import('../services/doc-ingest/extract.js')
const wfc = await import('../scripts/install-workflow-check.js')

const INSTALL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../install')
const haveTools = ['bash', 'jq'].every((t) => spawnSync(t, ['--version']).status === 0)

interface CardArgs { title: string; workspace: string; type: string; start: boolean; description: string; completion_goal: string }

function cardArgs(kase: 'good' | 'bad', workspace: string): CardArgs {
  const r = spawnSync('bash', ['-c', 'set -euo pipefail; source "$0/workflow-check-lib.sh"; okwf_card_args "$1" "$2" "$(okwf_run_id)"', INSTALL_DIR, kase, workspace], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`workflow-check-lib.sh failed: ${r.stderr}`)
  return JSON.parse(r.stdout) as CardArgs
}

beforeAll(() => {
  initDb()
  getDb().prepare("INSERT INTO users (username, password_hash, role) VALUES ('ok-verify-wf', 'x', 'admin')").run()
})
afterAll(() => {
  for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) fs.rmSync(f, { force: true })
  fs.rmSync(TMP_KB, { recursive: true, force: true })
})

describe.skipIf(!haveTools)('the card install/workflow-check.sh files', () => {
  for (const kase of ['good', 'bad'] as const) {
    it(`${kase}: starts from planning without plan approval and ends in AI review, not straight in human review`, () => {
      const a = cardArgs(kase, 'ok-check-1-1')
      expect(a.type).toBe('project')
      expect(isTransitionAllowed('project', 'planning', 'working')).toBe(true)
      const route = decideWorkerEndRoute(
        { type: 'project', create_pr: 0, delegate_mode: 0, pr_number: null, pr_url: null, routine_id: null, skip_ai_review: 0, origin: null } as never,
        { redPath: false, filesKnown: false, uiTouched: false, hasDelegatorParent: false },
      )
      expect(route.status).toBe('ai_review')
    })
  }

  it('a plain task (what install/verify.sh files) would skip the reviewer — why the check uses a project', () => {
    const route = decideWorkerEndRoute(
      { type: 'task', create_pr: 0, delegate_mode: 0, pr_number: null, pr_url: null, routine_id: null, skip_ai_review: 0, origin: null } as never,
      { redPath: false, filesKnown: false, uiTouched: false, hasDelegatorParent: false },
    )
    expect(route.status).toBe('review')
  })
})

describe('scripts/install-workflow-check.ts', () => {
  it('refuses anything that is not its own workspace or user', () => {
    expect(() => wfc.parseWorkflowCheckInput({ action: 'teardown', workspace: 'acme' })).toThrow(/ok-check-/)
    expect(() => wfc.parseWorkflowCheckInput({ action: 'setup', workspace: 'ok-check-1-22', username: 'admin' })).toThrow(/ok-verify/)
    expect(() => wfc.parseWorkflowCheckInput({ action: 'drop' })).toThrow(/action/)
    expect(() => wfc.teardownCheck('acme')).toThrow(/ok-check-/)
  })

  it('setup → one key limited to the test workspace; teardown removes it all, twice is safe', () => {
    const ws = 'ok-check-1700000000-42'
    const out = wfc.runWorkflowCheck(wfc.parseWorkflowCheckInput({ action: 'setup', workspace: ws, username: 'ok-verify-wf' })) as { token: string; key_id: number }
    expect(out.token.startsWith('cc_live_')).toBe(true)
    expect(getWorkspace(ws)).toBeTruthy()
    const key = resolveAgentKey(out.token)
    expect(key.status).toBe('ok')
    if (key.status === 'ok') {
      expect(key.key.workspaces).toEqual([ws])
      expect(key.key.scopes).not.toContain('board:done')
      expect(key.key.scopes).toEqual(expect.arrayContaining(['board:write', 'board:start', 'board:cancel', 'board:delete']))
    }
    expect(wfc.listCheckWorkspaces()).toEqual([ws])
    // A second setup for the same workspace is refused, never silently reused.
    expect(() => wfc.setupCheck({ workspace: ws, username: 'ok-verify-wf' })).toThrow(/already exists/)

    fs.mkdirSync(path.join(TMP_KB, ws), { recursive: true })
    const t1 = wfc.teardownCheck(ws)
    expect(t1).toMatchObject({ keys: 1, members: 1, workspace_row: true })
    expect(resolveAgentKey(out.token).status).toBe('unknown')
    expect(getWorkspace(ws)).toBeFalsy()
    expect(wfc.listCheckWorkspaces()).toEqual([])
    const t2 = wfc.teardownCheck(ws)
    expect(t2).toMatchObject({ keys: 0, members: 0, workspace_row: false, kb_folder: false })
  })

  it('sweep removes every leftover ok-check-* workspace and nothing else', () => {
    getDb().prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('acme-real', 'Acme')").run()
    wfc.setupCheck({ workspace: 'ok-check-1-1001', username: 'ok-verify-wf' })
    wfc.setupCheck({ workspace: 'ok-check-1-1002', username: 'ok-verify-wf' })
    const r = wfc.runWorkflowCheck({ action: 'sweep' }) as { swept: { workspace: string }[] }
    expect(r.swept.map(s => s.workspace)).toEqual(['ok-check-1-1001', 'ok-check-1-1002'])
    expect(wfc.listCheckWorkspaces()).toEqual([])
    expect(getWorkspace('acme-real')).toBeTruthy()
  })
})

describe('install/samples/cancellation-policy.pdf', () => {
  it("is read by the app's own PDF reader as 48 hours' notice to cancel", () => {
    const buf = fs.readFileSync(path.join(INSTALL_DIR, 'samples/cancellation-policy.pdf'))
    const doc = extractDocument('cancellation-policy.pdf', buf)
    expect(doc.kind).toBe('pdf')
    expect(doc.markdown).toContain("Customers need 48 hours' notice to cancel.")
    expect(doc.markdown).not.toMatch(/24 hours/)
  })
})
