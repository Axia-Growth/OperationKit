/**
 * The agent ID the edit form opens never leaves the agents folder (obj 905254,
 * CodeQL js/path-injection on the file read in readFirst).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-codeql-905254-builder-')))
const AGENTS = path.join(TMP, 'agents')
const OUTSIDE = path.join(TMP, 'outside')
process.env.DB_PATH = path.join(TMP, 'cc.db')
process.env.AGENT_FILES_DIR = AGENTS

const { AgentBuilderError, agentForEdit } = await import('./agent-builder.js')

function refusal(slug: string): { status: number; code?: string } {
  try {
    agentForEdit(slug)
  } catch (err) {
    if (err instanceof AgentBuilderError) return { status: err.status, code: err.code }
    throw err
  }
  throw new Error('expected a refusal')
}

beforeAll(() => {
  fs.mkdirSync(path.join(AGENTS, 'broken'), { recursive: true })
  fs.mkdirSync(OUTSIDE, { recursive: true })
  fs.writeFileSync(path.join(AGENTS, 'broken', 'agent.yaml'), ': : not an agent file\n')
  fs.writeFileSync(path.join(OUTSIDE, 'agent.yaml'), 'name: Outside\n')
})
afterEach(() => vi.restoreAllMocks())
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }))

describe('agent builder file read containment (codeql 905254)', () => {
  it('refuses traversal and absolute paths as an agent ID and reads nothing', () => {
    const read = vi.spyOn(fs, 'readFileSync')
    for (const slug of ['../outside', '..', '../../../../etc', '/etc', OUTSIDE, 'broken/../../outside', 'broken/', '']) {
      expect(refusal(slug), slug).toEqual({ status: 404, code: 'not_found' })
    }
    expect(read).not.toHaveBeenCalled()
  })

  it('still reads an agent file inside the agents folder (legit input unchanged)', () => {
    const read = vi.spyOn(fs, 'readFileSync')
    // 422 = the file was found and read, and the agent file checker refused its content.
    expect(refusal('broken')).toEqual({ status: 422, code: 'unreadable' })
    expect(read.mock.calls.map(c => String(c[0]))).toContain(path.join(AGENTS, 'broken', 'agent.yaml'))
  })
})
