/**
 * obj 901865 — the worker prompt and Full Auto. Off (default) = the prompt is
 * byte-identical to a prompt built with no Full Auto table rows at all. On for
 * the card's bot in the card's workspace = one block after the
 * owner-precedence block, listing every hard stop. On for another bot, or in
 * another workspace = nothing.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { Objective } from '@operationkit/shared'

process.env.JWT_SECRET = 'test-secret-full-auto-prompt-x'
const TMP_DB = path.join(os.tmpdir(), `cc-full-auto-prompt-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
vi.mock('node-pty', () => ({ spawn: vi.fn() }))
vi.mock('./context-builder.js', () => ({ buildContext: () => '' }))

const { initDb, getDb } = await import('../db/index.js')
const { buildPrompt } = await import('./prompt-builder.js')
const { setBotFullAuto, FULL_AUTO_HARD_STOPS } = await import('./full-auto.js')

const set = (workspace: string, slug: string, enabled: boolean) => setBotFullAuto(getDb(), { workspace, slug, enabled, actor: 'operator', userId: 1 })
const HEADING = '## Full Auto is on for you in this workspace'

const card = (over: Partial<Objective> = {}): Objective =>
  ({
    id: 999996, title: 'Add the export button', description: 'Build it.', status: 'working', agent_context: 'dev', workspace: 'growth',
    project: null, category: 'build', parent_id: null, depth: 0, completion_goal: 'One open PR with CI green.', acceptance_criteria: null, approved_plan: null,
    ai_review_verdict: null, ai_review_findings: null, workflow_hint: null, type: 'task', effort: 'medium', model: 'default',
    delegate_mode: false, create_pr: false, has_blockers: false, session_count: 0, created_at: '2026-11-26T00:00:00Z', updated_at: '2026-11-26T00:00:00Z',
    ...over,
  }) as Objective

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
})

afterAll(() => {
  try { getDb().close() } catch { /* already closed */ }
  for (const s of ['', '-wal', '-shm']) { const f = `${TMP_DB}${s}`; if (fs.existsSync(f)) fs.unlinkSync(f) }
})

describe('Full Auto in the worker prompt', () => {
  it('off: byte-identical, with or without an off row', () => {
    const before = buildPrompt(card())
    expect(before).not.toContain('Full Auto')
    set('growth', 'dev', true)
    set('growth', 'dev', false)
    expect(buildPrompt(card())).toBe(before)
  })

  it('on for the card\'s bot: one block after the owner-precedence block, every hard stop listed', () => {
    set('growth', 'dev', true)
    const p = buildPrompt(card())
    const at = p.indexOf(HEADING)
    expect(at).toBeGreaterThan(p.indexOf('## Owner instructions outrank card text'))
    for (const h of FULL_AUTO_HARD_STOPS) expect(p.slice(at)).toContain(h.label)
    expect(p.split(HEADING).length).toBe(2)
    set('growth', 'dev', false)
  })

  it('on for another bot in the same workspace: nothing for this card', () => {
    set('growth', 'sales', true)
    expect(buildPrompt(card())).not.toContain('Full Auto')
    expect(buildPrompt(card({ agent_context: 'sales' }))).toContain(HEADING)
    expect(buildPrompt(card({ agent_context: 'general' }))).not.toContain('Full Auto')
    set('growth', 'sales', false)
  })

  it('on in another workspace: nothing for this card', () => {
    set('other', 'dev', true)
    expect(buildPrompt(card())).not.toContain('Full Auto')
    expect(buildPrompt(card({ workspace: 'other' }))).toContain(HEADING)
  })
})
