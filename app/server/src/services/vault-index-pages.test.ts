/**
 * F28 / obj 902491 — server-written workspace `index.md` and `active.md`,
 * `audits/` layout target, and `kb_capture_layout=log-by-month` support.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import {
  activeFile,
  auditsDir,
  captureDir,
  captureDocPattern,
  captureSubdir,
  indexFile,
  isCaptureDocUnder,
  isCapturePath,
  KB_CAPTURE_LAYOUT_SETTING,
} from '../lib/vault-layout.js'
import {
  refreshAllVaultIndexPages,
  refreshWorkspaceIndexPages,
  startVaultIndexPagesScheduler,
  stopVaultIndexPagesScheduler,
} from './vault-index-pages.js'

vi.mock('./kb-semantic/service.js', () => ({
  noteKbChanged: vi.fn(),
}))

const { noteKbChanged } = await import('./kb-semantic/service.js')

let tmpRoot = ''
let db: Database.Database

function createTestDb(layout?: string): Database.Database {
  const d = new Database(':memory:')
  d.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE objectives (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queue',
      agent_context TEXT NOT NULL DEFAULT 'general',
      workspace TEXT,
      deleted_at TEXT,
      updated_at TEXT NOT NULL
    );
  `)
  if (layout !== undefined) {
    d.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(KB_CAPTURE_LAYOUT_SETTING, layout)
  }
  return d
}

function writeDoc(rel: string, content: string) {
  const abs = path.join(tmpRoot, ...rel.split('/'))
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, content, 'utf8')
  return abs
}

beforeEach(() => {
  vi.clearAllMocks()
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-index-pages-test-'))
  db = createTestDb()
})

afterEach(() => {
  stopVaultIndexPagesScheduler()
  try { db.close() } catch { /* ignore */ }
  fs.rmSync(tmpRoot, { recursive: true, force: true })
})

describe('vault-layout audits/ target', () => {
  it('exposes auditsDir and routes captureDir/captureSubdir audit kind to audits/', () => {
    const nov = new Date('2026-11-17T12:00:00Z')
    expect(auditsDir('acme')).toBe('workspaces/acme/audits')
    expect(auditsDir('personal')).toBe('personal/audits')
    expect(auditsDir(null)).toBe('personal/audits')
    expect(captureDir('acme', nov, 'decisions', 'audit')).toBe('workspaces/acme/audits')
    expect(captureDir('acme', nov, 'log-by-month', 'audit')).toBe('workspaces/acme/audits')
    expect(captureSubdir(nov, 'decisions', 'audit')).toBe('audits')
    expect(captureSubdir(nov, 'log-by-month', 'audit')).toBe('audits')
  })

  it('recognises audits/ captures under log-by-month while keeping decisions layout strict', () => {
    const auditDoc = '/srv/second-brain/workspaces/acme/audits/2026-12-06-audit.md'
    expect(captureDocPattern('decisions').test(auditDoc)).toBe(false)
    expect(captureDocPattern('log-by-month').test(auditDoc)).toBe(true)
    expect(isCaptureDocUnder(auditDoc, '/srv/second-brain/workspaces/acme', 'log-by-month')).toBe(true)
    expect(isCaptureDocUnder(auditDoc, '/srv/second-brain/workspaces/acme', 'decisions')).toBe(false)
    expect(isCapturePath(auditDoc, 'log-by-month')).toBe(true)
    expect(isCapturePath(auditDoc, 'decisions')).toBe(false)
  })
})

describe('vault-index-pages server generation', () => {
  it('generates index.md and active.md at indexFile()/activeFile() paths and excludes unsafe files', () => {
    writeDoc('workspaces/acme/decisions/2026-12-01-pricing.md', '---\ntitle: Pricing Choice\ntype: decision\n---\n\n# Pricing\n')
    writeDoc('workspaces/acme/audits/2026-12-05-security-audit.md', '# Security Audit\nFindings here.\n')
    writeDoc('workspaces/acme/overview.md', 'Overview notes with no heading.\n')
    // Must never be indexed:
    writeDoc('workspaces/acme/.kb-wiki/trash/deleted.md', '# Trashed\n')
    writeDoc('workspaces/acme/.trash/old.md', '# Old\n')
    writeDoc('workspaces/acme/credentials.md', '# Secret creds\n')
    writeDoc('workspaces/acme/secrets/prod.md', '# Prod secrets\n')

    db.prepare('INSERT INTO objectives (id, title, status, agent_context, workspace, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(101, 'Build billing API', 'working', 'cto', 'acme', '2026-12-06 18:00:00')
    db.prepare('INSERT INTO objectives (id, title, status, agent_context, workspace, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(102, 'Review onboarding copy', 'review', 'general', 'acme', '2026-12-06 17:00:00')
    db.prepare('INSERT INTO objectives (id, title, status, agent_context, workspace, deleted_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(103, 'Deleted task', 'working', 'general', 'acme', '2026-12-06 16:00:00', '2026-12-06 16:00:00')
    db.prepare('INSERT INTO objectives (id, title, status, agent_context, workspace, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(104, 'Other workspace task', 'working', 'general', 'beta', '2026-12-06 18:30:00')

    const now = new Date('2026-12-06T19:00:00Z')
    const res = refreshWorkspaceIndexPages('acme', { db, kbRoot: tmpRoot, now, workspaceName: 'Acme Corp' })

    expect(res.skipped).toBeUndefined()
    expect(res.indexPath).toBe(path.join(tmpRoot, indexFile('acme')))
    expect(res.activePath).toBe(path.join(tmpRoot, activeFile('acme')))
    expect(res.layout).toBe('decisions')
    expect(res.indexedFiles).toBe(3)
    expect(res.activeObjectives).toBe(2)
    expect(res.written).toEqual({ index: true, active: true })

    const indexMd = fs.readFileSync(res.indexPath, 'utf8')
    expect(indexMd).toContain('generator: server/vault-index-pages')
    expect(indexMd).toContain('capture_layout: decisions')
    expect(indexMd).toContain('# Acme Corp — Index')
    expect(indexMd).toContain('(new captures → `decisions/`, audits → `audits/`)')
    expect(indexMd).toContain('[Pricing Choice](decisions/2026-12-01-pricing.md) _[decision]_')
    expect(indexMd).toContain('[Security Audit](audits/2026-12-05-security-audit.md)')
    expect(indexMd).toContain('[Overview](overview.md)')
    expect(indexMd).not.toContain('Trashed')
    expect(indexMd).not.toContain('credentials.md')
    expect(indexMd).not.toContain('secrets/prod.md')

    const activeMd = fs.readFileSync(res.activePath, 'utf8')
    expect(activeMd).toContain('type: active-state')
    expect(activeMd).toContain('capture_layout: decisions')
    expect(activeMd).toContain('# Acme Corp — Active State')
    expect(activeMd).toContain('CC-101 Build billing API')
    expect(activeMd).toContain('CC-102 Review onboarding copy')
    expect(activeMd).not.toContain('CC-103') // soft-deleted excluded
    expect(activeMd).not.toContain('CC-104') // other workspace excluded

    // Re-index hook was called for both generated files.
    expect(noteKbChanged).toHaveBeenCalledWith(res.indexPath)
    expect(noteKbChanged).toHaveBeenCalledWith(res.activePath)

    // Second run with no content changes is a no-op (skips redundant disk writes).
    vi.clearAllMocks()
    const second = refreshWorkspaceIndexPages('acme', { db, kbRoot: tmpRoot, now: new Date('2026-12-06T19:15:00Z'), workspaceName: 'Acme Corp' })
    expect(second.written).toEqual({ index: false, active: false })
    expect(noteKbChanged).not.toHaveBeenCalled()
  })

  it('respects kb_capture_layout=log-by-month in index.md and active.md', () => {
    db.close()
    db = createTestDb('log-by-month')

    writeDoc('workspaces/acme/log/2026-11/2026-11-20-nov-decision.md', '---\ntitle: November Decision\ntype: decision\n---\n')
    writeDoc('workspaces/acme/log/2026-12/2026-12-04-dec-decision.md', '---\ntitle: December Decision\ntype: decision\n---\n')
    writeDoc('workspaces/acme/audits/2026-12-06-code-audit.md', '---\ntitle: Code Audit\ntype: audit\n---\n')
    writeDoc('workspaces/acme/decisions/2026-10-01-legacy.md', '# Legacy Decision\n')

    const now = new Date('2026-12-06T20:00:00Z')
    const res = refreshWorkspaceIndexPages('acme', { db, kbRoot: tmpRoot, now })

    expect(res.layout).toBe('log-by-month')
    expect(res.indexedFiles).toBe(4)

    const indexMd = fs.readFileSync(res.indexPath, 'utf8')
    expect(indexMd).toContain('capture_layout: log-by-month')
    expect(indexMd).toContain('(new captures → `log/2026-12/`, audits → `audits/`)')
    expect(indexMd).toContain('## log/2026-12/')
    expect(indexMd).toContain('## log/2026-11/')
    expect(indexMd).toContain('## audits/')
    expect(indexMd).toContain('## decisions/')
    // Newest monthly log appears before older monthly log and before legacy decisions/
    expect(indexMd.indexOf('## log/2026-12/')).toBeLessThan(indexMd.indexOf('## log/2026-11/'))
    expect(indexMd.indexOf('## log/2026-11/')).toBeLessThan(indexMd.indexOf('## audits/'))
    expect(indexMd.indexOf('## audits/')).toBeLessThan(indexMd.indexOf('## decisions/'))

    const activeMd = fs.readFileSync(res.activePath, 'utf8')
    expect(activeMd).toContain('capture_layout: log-by-month')
  })

  it('skips workspaces whose folder does not exist on disk and refreshes personal/ when present', () => {
    const missing = refreshWorkspaceIndexPages('ghost', { db, kbRoot: tmpRoot })
    expect(missing.skipped).toBe('workspace folder does not exist')
    expect(fs.existsSync(path.join(tmpRoot, 'workspaces/ghost'))).toBe(false)

    writeDoc('personal/decisions/2026-12-01-note.md', '# Personal Note\n')
    const all = refreshAllVaultIndexPages({ db, kbRoot: tmpRoot, now: new Date('2026-12-06T20:00:00Z') })
    const personal = all.find(r => r.workspace === 'personal')
    expect(personal).toBeDefined()
    expect(personal!.indexPath).toBe(path.join(tmpRoot, indexFile('personal')))
    expect(personal!.activePath).toBe(path.join(tmpRoot, activeFile('personal')))
    expect(fs.existsSync(personal!.indexPath)).toBe(true)
    expect(fs.existsSync(personal!.activePath)).toBe(true)
  })

  it('start/stop scheduler is idempotent', () => {
    startVaultIndexPagesScheduler()
    startVaultIndexPagesScheduler()
    stopVaultIndexPagesScheduler()
    stopVaultIndexPagesScheduler()
  })
})
