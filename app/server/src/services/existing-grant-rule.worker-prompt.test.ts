/**
 * obj 904834 (decision #2164) — the card worker's brief carries the "do not ask
 * for access that already exists" rule, word for word, exactly once.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Objective } from '@operationkit/shared'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))
vi.mock('../db/index.js', () => ({
  getDb: () => ({ prepare: () => ({ get: () => undefined, all: () => [], run: () => ({ changes: 0 }) }) }),
}))
vi.mock('./context-builder.js', () => ({ buildContext: () => '' }))

import { buildPrompt } from './prompt-builder.js'
import { EXISTING_GRANT_RULE_LINES } from '../lib/existing-grant-rule.js'

const card = (over: Partial<Objective>): Objective =>
  ({
    id: 999997, title: 'Add the export button', description: 'Build it.', status: 'working', agent_context: 'cto', workspace: 'operator',
    project: null, category: 'build', parent_id: null, depth: 0, completion_goal: null, acceptance_criteria: null, approved_plan: null,
    ai_review_verdict: null, ai_review_findings: null, workflow_hint: null, type: 'task', effort: 'medium', model: 'default',
    delegate_mode: false, create_pr: false, has_blockers: false, session_count: 0, created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-20T00:00:00Z',
    ...over,
  }) as Objective

describe('the card worker brief (buildPrompt)', () => {
  it('holds every line of the rule, once', () => {
    const prompt = buildPrompt(card({}))
    for (const line of EXISTING_GRANT_RULE_LINES) {
      expect(prompt).toContain(line)
      expect(prompt.split(line)).toHaveLength(2)
    }
  })

  it('holds it for a PR card too', () => {
    const prompt = buildPrompt(card({ create_pr: true, project: 'app' }))
    for (const line of EXISTING_GRANT_RULE_LINES) expect(prompt).toContain(line)
  })
})
