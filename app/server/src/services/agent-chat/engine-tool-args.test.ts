// obj 902472 (F8): a tool call whose arguments are not valid JSON never runs the
// tool (it used to run with {}), and an unexpected tool crash is logged with the
// bot slug and tool name. A ToolUseError (the tool saying no on purpose) is not.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('node-pty', () => ({ spawn: () => { throw new Error('no pty in tests') } }))

const handler = vi.fn()
vi.mock('./tools.js', async importOriginal => {
  const real = await importOriginal<typeof import('./tools.js')>()
  return { ...real, runChatTool: (...a: unknown[]) => handler(...a) }
})

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-tool-args-'))
process.env.DB_PATH = path.join(TMP_DIR, 'cc.db')
process.env.JWT_SECRET = 'engine-tool-args-test-secret-0123456789'

const { initDb } = await import('../../db/index.js')
const { runModelLoop, parseToolArguments } = await import('./engine.js')
const { ToolUseError } = await import('./tools.js')

beforeAll(() => { initDb() })
afterAll(() => { fs.rmSync(TMP_DIR, { recursive: true, force: true }) })
beforeEach(() => { handler.mockReset() })

async function run(args: string) {
  const replies = [
    { content: null, toolCalls: [{ id: 'c1', type: 'function', function: { name: 'list_objectives', arguments: args } }] },
    { content: 'done', toolCalls: [] },
  ]
  const seen: Array<Array<{ role: string; content: unknown }>> = []
  const provider = {
    id: 'stub', model: 'stub-1', label: 'Stub',
    complete: async (req: { messages: Array<{ role: string; content: unknown }> }) => { seen.push(req.messages.map(m => ({ ...m }))); return replies.shift()! },
  }
  const records: Array<{ role: string; content: string; meta: Record<string, unknown> | null }> = []
  const r = await runModelLoop({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    provider: provider as any, system: 'sys', convo: [{ role: 'user', content: 'list' }], tools: [] as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    agent: { slug: 'f8-bot', name: 'F8', tools: [] } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ctx: { userId: 1, username: 'operator', workspace: 'operationkit', agent: { slug: 'f8-bot' } } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mcpTools: { specs: [], targets: new Map() } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    record: m => { records.push(m as any) },
  })
  return { r, seen, records }
}

describe('parseToolArguments', () => {
  it('empty is {}; an object parses; anything else is refused', () => {
    expect(parseToolArguments('')).toEqual({ ok: true, args: {} })
    expect(parseToolArguments(undefined)).toEqual({ ok: true, args: {} })
    expect(parseToolArguments('{"a":1}')).toEqual({ ok: true, args: { a: 1 } })
    for (const bad of ['{"title": "Fix the sit', '[1,2]', '"x"', 'null', '42']) expect(parseToolArguments(bad).ok).toBe(false)
  })
})

describe('chat loop tool arguments (obj 902472)', () => {
  it('truncated JSON never invokes the tool; the model is told to call again', async () => {
    const { r, seen, records } = await run('{"status": "working", "workspa')
    expect(handler).not.toHaveBeenCalled()
    expect(r.kind).toBe('answered')
    const toolMsg = seen[1].find(m => m.role === 'tool')!
    expect(String(toolMsg.content)).toMatch(/not valid JSON/)
    expect(String(toolMsg.content)).toMatch(/Call it again/)
    const row = records.find(m => m.role === 'tool')!
    expect(row.meta).toMatchObject({ ok: false, bad_arguments: true })
    // The parser's own message (which quotes the input) is not echoed.
    expect(row.content).not.toContain('workspa')
  })

  it('valid JSON still runs the tool with its arguments', async () => {
    handler.mockResolvedValue({ result: { ok: 1 }, summary: 'listed' })
    await run('{"status":"working"}')
    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler.mock.calls[0][2]).toEqual({ status: 'working' })
  })

  it('an unexpected crash is console.error-ed with bot slug and tool name; a ToolUseError is not', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      handler.mockRejectedValueOnce(new Error('boom'))
      const { records } = await run('{}')
      expect(records.find(m => m.role === 'tool')!.content).toBe('Tool failed: boom')
      expect(spy).toHaveBeenCalledTimes(1)
      expect(String(spy.mock.calls[0][0])).toContain('list_objectives')
      expect(String(spy.mock.calls[0][0])).toContain('f8-bot')
      spy.mockClear()
      handler.mockRejectedValueOnce(new ToolUseError('no such card'))
      await run('{}')
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})
