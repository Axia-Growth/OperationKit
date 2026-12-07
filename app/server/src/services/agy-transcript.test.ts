/**
 * Regression tests for Antigravity (`agy --output-format stream-json`) transcript
 * parsing, state detection, and deterministic intel extraction (obj 902540).
 *
 * Fixtures mirror the real agy stream-json shape: `init`, `step_update` tool
 * steps with repeated states (`ACTIVE` -> `DONE`), `agent_response`, terminal
 * `result` with `usage` (`input_tokens`, `output_tokens`, `thinking_tokens`,
 * `cache_read_tokens`), and multi-turn resumes — plus Claude & Codex baselines
 * to verify zero behavioral regression.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agy-transcript-'))
process.env.TRANSCRIPT_DIR = DIR
process.env.DB_PATH = path.join(DIR, 'test.db')

const aliveTmux = new Set<string>()
vi.mock('../ws/index.js', () => ({ broadcast: vi.fn(), broadcastToObjective: vi.fn() }))
vi.mock('./session-tmux.js', async (orig) => ({
  ...(await orig<typeof import('./session-tmux.js')>()),
  tmuxSessionAlive: (name: string) => aliveTmux.has(name),
  resolveSessionTranscript: (canonical: string) => canonical,
}))

const {
  isAgyEvent,
  isAgyResultEvent,
  parseAgyInitModel,
  agyStepToolCall,
  agyUsage,
  parseAgyResult,
} = await import('./antigravity-engine.js')
const { jsonlHasResult } = await import('./session-jsonl.js')
const { getSessionState } = await import('./session-control.js')
const { extractDeterministic } = await import('./session-intel-parse.js')
const { countToolCalls } = await import('./session-death.js')

const J = (o: unknown) => JSON.stringify(o)

function writeJsonl(name: string, events: unknown[]): string {
  const p = path.join(DIR, `${name}.jsonl`)
  fs.writeFileSync(p, events.map(J).join('\n') + '\n')
  return p
}

// Trimmed copy of a real agy stream-json transcript (no credentials, tokens or emails).
const AGY_CONV = '11111111-2222-3333-4444-555555555555'

const AGY_INIT_TURN1 = {
  event: 'init',
  conversation_id: AGY_CONV,
  init: {
    model: 'gemini-4-neon-high',
    cwd: '/workspace',
    tools: [
      'run_command',
      'read_file',
      'write_file',
      'edit_file',
      'write_to_file',
      'replace_file_content',
      'multi_replace_file_content',
      'view_file',
      'invoke_subagent',
    ],
    permission_mode: 'bypass',
  },
}

const AGY_TOOL_STEPS_TURN1 = [
  // step 2: run_command emitted twice (ACTIVE then DONE) — must count as 1 tool call, 1 command
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 2,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: { CommandLine: 'git status -sb' } },
    },
  },
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 2,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: { CommandLine: 'git status -sb' } },
    },
  },
  // step 3: read_file of a skill + agent persona (repeated states)
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 3,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'read_file',
      tool_info: { name: 'read_file', parameters: { Path: '/workspace/skills/audit-check/SKILL.md' } },
    },
  },
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 3,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'read_file',
      tool_info: { name: 'read_file', parameters: { Path: '/workspace/skills/audit-check/SKILL.md' } },
    },
  },
  // step 4: read_file of an agent persona
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 4,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'read_file',
      tool_info: { name: 'read_file', parameters: { Path: '/workspace/agents/general.md' } },
    },
  },
  // step 5: write_file (ACTIVE lacks params, DONE has Path — file must still be recorded)
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 5,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'write_file',
      tool_info: { name: 'write_file', parameters: {} },
    },
  },
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 5,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'write_file',
      tool_info: { name: 'write_file', parameters: { Path: '/workspace/app/server/src/new-helper.ts' } },
    },
  },
  // step 6: edit_file on an existing file (ACTIVE + DONE)
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 6,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'edit_file',
      tool_info: { name: 'edit_file', parameters: { Path: '/workspace/app/server/src/existing.ts' } },
    },
  },
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 6,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'edit_file',
      tool_info: { name: 'edit_file', parameters: { Path: '/workspace/app/server/src/existing.ts' } },
    },
  },
  // step 7: invoke_subagent
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 7,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'invoke_subagent',
      tool_info: { name: 'invoke_subagent', parameters: { TypeName: 'research', Role: 'Codebase Researcher' } },
    },
  },
  // non-tool step_update (agent_response) must NOT increment toolCalls
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 8,
      state: 'DONE',
      step_type: 'agent_response',
      duration_seconds: 4.2,
      usage: { input_tokens: 12000, output_tokens: 400, thinking_tokens: 150, cache_read_tokens: 8000, total_tokens: 12400 },
    },
  },
]

const AGY_RESULT_TURN1 = {
  event: 'result',
  result: {
    conversation_id: AGY_CONV,
    status: 'SUCCESS',
    response: 'Implemented the fix and opened PR #1099.',
    error: '',
    duration_seconds: 45.5,
    num_turns: 4,
    usage: {
      input_tokens: 100000,
      output_tokens: 12000,
      thinking_tokens: 3000,
      cache_read_tokens: 25000,
      total_tokens: 112000,
    },
    finished_reason: 'completed',
  },
}

const AGY_INIT_TURN2 = {
  ...AGY_INIT_TURN1,
}

const AGY_TOOL_STEPS_TURN2 = [
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 10,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'replace_file_content',
      tool_info: { name: 'replace_file_content', parameters: { TargetFile: '/workspace/app/server/src/second.ts' } },
    },
  },
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 10,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'replace_file_content',
      tool_info: { name: 'replace_file_content', parameters: { TargetFile: '/workspace/app/server/src/second.ts' } },
    },
  },
  {
    event: 'step_update',
    step_update: {
      conversation_id: AGY_CONV,
      step_index: 11,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } },
    },
  },
]

const AGY_RESULT_TURN2 = {
  event: 'result',
  result: {
    conversation_id: AGY_CONV,
    status: 'SUCCESS',
    response: 'All tests passing after follow-up.',
    error: '',
    duration_seconds: 22.0,
    num_turns: 2,
    usage: {
      input_tokens: 40000,
      output_tokens: 5000,
      thinking_tokens: 1000,
      cache_read_tokens: 10000,
      total_tokens: 45000,
    },
    finished_reason: 'completed',
  },
}

beforeAll(() => { /* tmpdir created at module load */ })
afterAll(() => { fs.rmSync(DIR, { recursive: true, force: true }) })
beforeEach(() => { aliveTmux.clear() })

describe('shared agy transcript helpers', () => {
  it('recognises agy events, SUCCESS results, init models, tool steps, and usage', () => {
    expect(isAgyEvent(AGY_INIT_TURN1)).toBe(true)
    expect(isAgyEvent({ type: 'assistant' })).toBe(false)
    expect(isAgyEvent({ foo: 1 })).toBe(false)

    expect(isAgyResultEvent(AGY_RESULT_TURN1)).toBe(true)
    expect(isAgyResultEvent({ event: 'result', result: { status: 'ERROR', error: 'boom' } })).toBe(false)
    expect(isAgyResultEvent({ type: 'result', subtype: 'success' })).toBe(false)

    expect(parseAgyInitModel(AGY_INIT_TURN1)).toBe('gemini-4-neon-high')
    expect(parseAgyInitModel({ type: 'system', subtype: 'init', model: 'claude' })).toBeNull()

    const step = agyStepToolCall(AGY_TOOL_STEPS_TURN1[0])
    expect(step).toMatchObject({
      conversationId: AGY_CONV,
      stepIndex: 2,
      state: 'ACTIVE',
      toolName: 'run_command',
      parameters: { CommandLine: 'git status -sb' },
    })
    // agent_response is not a tool step
    expect(agyStepToolCall(AGY_TOOL_STEPS_TURN1.at(-1))).toBeNull()

    expect(agyUsage(AGY_RESULT_TURN1)).toEqual({
      inputTokens: 100000,
      outputTokens: 12000,
      thinkingTokens: 3000,
      cacheReadTokens: 25000,
      totalTokens: 140000,
    })
    expect(parseAgyResult(AGY_RESULT_TURN1)?.duration_seconds).toBe(45.5)
  })
})

describe('jsonlHasResult', () => {
  it('returns true for agy SUCCESS result and false for init-only or ERROR-only agy', () => {
    const okPath = writeJsonl('has-result-agy-ok', [
      { type: 'prompt', timestamp: '2026-12-07T08:00:00Z' },
      AGY_INIT_TURN1,
      ...AGY_TOOL_STEPS_TURN1,
      AGY_RESULT_TURN1,
    ])
    const initOnlyPath = writeJsonl('has-result-agy-init', [
      { type: 'prompt', timestamp: '2026-12-07T08:00:00Z' },
      AGY_INIT_TURN1,
    ])
    const errOnlyPath = writeJsonl('has-result-agy-err', [
      AGY_INIT_TURN1,
      { event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: '429 RESOURCE_EXHAUSTED', usage: {} } },
    ])
    const claudeOkPath = writeJsonl('has-result-claude-ok', [
      { type: 'result', subtype: 'success', is_error: false, result: 'done' },
    ])

    expect(jsonlHasResult(okPath)).toBe(true)
    expect(jsonlHasResult(initOnlyPath)).toBe(false)
    expect(jsonlHasResult(errOnlyPath)).toBe(false)
    expect(jsonlHasResult(claudeOkPath)).toBe(true)
  })
})

describe('getSessionState — agy tmux-alive and tmux-dead', () => {
  it('tmux-dead: agy SUCCESS result resolves to review; init-only or ERROR resolves to dead', () => {
    writeJsonl('cc-agy-dead-ok', [AGY_INIT_TURN1, ...AGY_TOOL_STEPS_TURN1, AGY_RESULT_TURN1])
    writeJsonl('cc-agy-dead-init', [AGY_INIT_TURN1])
    writeJsonl('cc-agy-dead-err', [
      AGY_INIT_TURN1,
      { event: 'result', result: { conversation_id: '', status: 'ERROR', error: 'quota exceeded', usage: {} } },
    ])

    expect(getSessionState('cc-agy-dead-ok')).toBe('review')
    expect(getSessionState('cc-agy-dead-init')).toBe('dead')
    expect(getSessionState('cc-agy-dead-err')).toBe('dead')
  })

  it('tmux-alive: trailing agy SUCCESS result -> review; step_update after result -> working', () => {
    writeJsonl('cc-agy-alive-done', [AGY_INIT_TURN1, ...AGY_TOOL_STEPS_TURN1, AGY_RESULT_TURN1])
    aliveTmux.add('cc-agy-alive-done')
    expect(getSessionState('cc-agy-alive-done')).toBe('review')

    // Turn 2 resumed: step_update after turn 1's result must report 'working'
    writeJsonl('cc-agy-alive-turn2', [
      AGY_INIT_TURN1,
      ...AGY_TOOL_STEPS_TURN1,
      AGY_RESULT_TURN1,
      AGY_INIT_TURN2,
      AGY_TOOL_STEPS_TURN2[0],
    ])
    aliveTmux.add('cc-agy-alive-turn2')
    expect(getSessionState('cc-agy-alive-turn2')).toBe('working')

    // Turn 2 finishes with SUCCESS result -> review
    writeJsonl('cc-agy-alive-turn2-done', [
      AGY_INIT_TURN1,
      ...AGY_TOOL_STEPS_TURN1,
      AGY_RESULT_TURN1,
      AGY_INIT_TURN2,
      ...AGY_TOOL_STEPS_TURN2,
      AGY_RESULT_TURN2,
    ])
    aliveTmux.add('cc-agy-alive-turn2-done')
    expect(getSessionState('cc-agy-alive-turn2-done')).toBe('review')
  })

  it('tmux-alive: Claude pending-work hold still works identically', () => {
    const now = new Date().toISOString()
    writeJsonl('cc-claude-pending', [
      {
        type: 'user',
        timestamp: now,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Next wakeup scheduled for 19:45:00 (in 1500s).' }] },
      },
      { type: 'result', subtype: 'success', is_error: false, result: 'Waiting…', session_id: 's1', uuid: 'r1' },
    ])
    aliveTmux.add('cc-claude-pending')
    expect(getSessionState('cc-claude-pending')).toBe('working')
  })
})

describe('extractDeterministic — Antigravity (agy) transcripts', () => {
  it('dedupes repeated step_update tool states, maps files/commands/skills/agents, sums multi-turn usage at $0, and dedupes duplicate results', async () => {
    const p = writeJsonl('det-agy-multi-turn', [
      { type: 'prompt', text: 'Run audit', timestamp: '2026-12-06T16:00:00Z' },
      AGY_INIT_TURN1,
      ...AGY_TOOL_STEPS_TURN1,
      AGY_RESULT_TURN1,
      // Exact duplicate of turn 1's result must add NOTHING
      AGY_RESULT_TURN1,
      { type: 'followup', text: 'Address feedback', timestamp: '2026-12-06T16:05:00Z' },
      AGY_INIT_TURN2,
      ...AGY_TOOL_STEPS_TURN2,
      AGY_RESULT_TURN2,
    ])

    const intel = await extractDeterministic(p)
    // Turn 1: 6 distinct tool steps (steps 2,3,4,5,6,7); Turn 2: 2 distinct tool steps (10,11) => 8 total
    expect(intel.toolCalls).toBe(8)
    expect(intel.commandsRun).toBe(2)
    expect(intel.filesCreated).toEqual(['/workspace/app/server/src/new-helper.ts'])
    expect(intel.filesModified).toEqual([
      '/workspace/app/server/src/existing.ts',
      '/workspace/app/server/src/second.ts',
    ])
    expect(intel.skillsUsed).toEqual(['audit-check'])
    expect(intel.agentsInvoked).toEqual(['general'])
    expect(intel.subagentsSpawned).toEqual(['research'])

    // Turn 1: 100000 + 12000 + 3000 + 25000 = 140000 (duplicate adds 0)
    // Turn 2:  40000 +  5000 + 1000 + 10000 =  56000
    expect(intel.totalTokens).toBe(196000)
    expect(intel.totalCost).toBe(0)
    expect(intel.modelUsage).toEqual({
      'gemini-4-neon-high': { tokens: 196000, cost_usd: 0 },
    })
    expect(intel.dailyUsage.reduce((s, d) => s + d.tokens, 0)).toBe(196000)
    expect(intel.dailyUsage.every(d => d.model === 'gemini-4-neon-high' && d.cost_usd === 0)).toBe(true)

    expect(intel.exitCode).toBe(0)
    expect(intel.completedWithAnswer).toBe(true)
    expect(intel.finalResultText).toBe('All tests passing after follow-up.')
    expect(intel.durationMs).toBe(67500)
    expect(intel.truncatedByUsageLimit).toBe(false)
    expect(intel.errors).toEqual([])
  })

  it('countToolCalls (session-death) also counts distinct agy step_update tool steps', () => {
    const lines = [AGY_INIT_TURN1, ...AGY_TOOL_STEPS_TURN1].map(J)
    expect(countToolCalls(lines)).toBe(6)
  })

  it('init-only or errored agy transcript yields 0 tools, 0 tokens, completedWithAnswer=false', async () => {
    const initOnly = await extractDeterministic(writeJsonl('det-agy-init-only', [AGY_INIT_TURN1]))
    expect(initOnly.toolCalls).toBe(0)
    expect(initOnly.totalTokens).toBe(0)
    expect(initOnly.completedWithAnswer).toBe(false)
    expect(initOnly.truncatedByUsageLimit).toBe(false)

    const authErr = await extractDeterministic(writeJsonl('det-agy-auth-err', [
      AGY_INIT_TURN1,
      {
        event: 'result',
        result: {
          conversation_id: '',
          status: 'ERROR',
          response: '',
          error: 'authentication failed or timed out',
          duration_seconds: 1,
          num_turns: 0,
          usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0 },
        },
      },
    ]))
    expect(authErr.toolCalls).toBe(0)
    expect(authErr.totalTokens).toBe(0)
    expect(authErr.exitCode).toBe(1)
    expect(authErr.completedWithAnswer).toBe(false)
    expect(authErr.truncatedByUsageLimit).toBe(false)
    expect(authErr.errors).toEqual(['authentication failed or timed out'])
  })

  it('sets truncatedByUsageLimit only on a terminal quota/429 error (AGY_QUOTA_RE), and clears on recovery', async () => {
    const quotaErr = await extractDeterministic(writeJsonl('det-agy-quota-err', [
      AGY_INIT_TURN1,
      AGY_TOOL_STEPS_TURN1[0],
      {
        event: 'result',
        result: {
          conversation_id: AGY_CONV,
          status: 'ERROR',
          response: '',
          error: '429 RESOURCE_EXHAUSTED: Quota exhausted for model',
          duration_seconds: 3,
          num_turns: 1,
          usage: { input_tokens: 500, output_tokens: 10 },
        },
      },
    ]))
    expect(quotaErr.truncatedByUsageLimit).toBe(true)
    expect(quotaErr.completedWithAnswer).toBe(false)
    expect(quotaErr.toolCalls).toBe(1)

    // Mid-run quota error followed by a clean SUCCESS result clears the flag
    const recovered = await extractDeterministic(writeJsonl('det-agy-quota-recovered', [
      AGY_INIT_TURN1,
      {
        event: 'result',
        result: {
          conversation_id: AGY_CONV,
          status: 'ERROR',
          response: '',
          error: 'RESOURCE_EXHAUSTED',
          duration_seconds: 1,
          num_turns: 0,
          usage: {},
        },
      },
      AGY_INIT_TURN2,
      AGY_RESULT_TURN1,
    ]))
    expect(recovered.truncatedByUsageLimit).toBe(false)
    expect(recovered.completedWithAnswer).toBe(true)
  })
})

describe('Claude and Codex fixtures remain byte-for-byte identical', () => {
  it('Claude fixture produces exact expected counts, usage, cost, and answer', async () => {
    const p = writeJsonl('det-claude-baseline', [
      { type: 'prompt', timestamp: '2026-12-06T12:00:00Z' },
      {
        type: 'assistant',
        timestamp: '2026-12-06T12:00:10Z',
        message: {
          content: [
            { type: 'tool_use', name: 'Read', input: { file_path: '/workspace/skills/demo/SKILL.md' } },
            { type: 'tool_use', name: 'Write', input: { file_path: '/workspace/a.ts' } },
            { type: 'tool_use', name: 'Edit', input: { file_path: '/workspace/b.ts' } },
            { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } },
          ],
        },
      },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 'claude-s1',
        uuid: 'u-1',
        result: 'Claude finished.',
        duration_ms: 15000,
        total_cost_usd: 0.42,
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 300, cache_creation_input_tokens: 100 },
        modelUsage: {
          'claude-opus-5-5': {
            costUSD: 0.42,
            inputTokens: 1000,
            outputTokens: 200,
            cacheReadInputTokens: 300,
            cacheCreationInputTokens: 100,
          },
        },
      },
    ])
    const intel = await extractDeterministic(p)
    expect(intel.toolCalls).toBe(4)
    expect(intel.commandsRun).toBe(1)
    expect(intel.filesCreated).toEqual(['/workspace/a.ts'])
    expect(intel.filesModified).toEqual(['/workspace/b.ts'])
    expect(intel.skillsUsed).toEqual(['demo'])
    expect(intel.totalTokens).toBe(1600)
    expect(intel.totalCost).toBeCloseTo(0.42, 6)
    expect(intel.modelUsage['claude-opus-5-5']).toEqual({ tokens: 1600, cost_usd: 0.42 })
    expect(intel.exitCode).toBe(0)
    expect(intel.completedWithAnswer).toBe(true)
    expect(intel.finalResultText).toBe('Claude finished.')
  })

  it('Codex fixture produces exact expected tokens, cost=0, and modelUsage=codex', async () => {
    const p = writeJsonl('det-codex-baseline', [
      { type: 'prompt', timestamp: '2026-12-06T12:00:00Z' },
      { type: 'thread.started', thread_id: 'th-1' },
      { type: 'turn.completed', usage: { input_tokens: 4000, output_tokens: 800, cached_input_tokens: 2000 } },
    ])
    const intel = await extractDeterministic(p)
    expect(intel.totalTokens).toBe(4800)
    expect(intel.totalCost).toBe(0)
    expect(intel.modelUsage).toEqual({ codex: { tokens: 4800, cost_usd: 0 } })
    expect(intel.exitCode).toBe(0)
  })
})
