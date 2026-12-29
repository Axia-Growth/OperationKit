import { describe, expect, it } from 'vitest'
import { connectorBlockLine, connectorBlockReason } from './connector-block-reason.js'

describe('why a card has no connected account, in plain words (obj 902855)', () => {
  it('a fixed agent list: says the account is not on the agent\'s list and that only an admin changes it', () => {
    const r = connectorBlockReason('bot_scope', 'GitHub')
    expect(r.why).toBe("the agent that works this card has a fixed list of connected accounts it may use, and GitHub is not on that list")
    expect(r.fix).toMatch(/Only an admin can change the agent's list/)
    expect(r.fix).toMatch(/"Who can use it" rule cannot add it, even when it says All agents/)
  })

  it('work assigned by others: names the owner\'s switch and where it is', () => {
    const r = connectorBlockReason('delegated_card', 'Google Workspace')
    expect(r.why).toBe('someone else assigned this card to its owner, and the owner has not allowed their Google Workspace on work assigned by others')
    expect(r.fix).toBe('The owner switches on "Work assigned by others" in Settings, Connectors, Google Workspace, Who can use it.')
  })

  it('reads as words a person understands: no internal names, no dashes as punctuation', () => {
    for (const cause of ['bot_scope', 'delegated_card'] as const) {
      const line = connectorBlockLine(cause, 'GitHub')
      expect(line).not.toMatch(/bot_scope|delegated_card|allow_delegated|_PACKS|pack\b|obj \d+/)
      expect(line).not.toMatch(/ - | – | — |→/)
      expect(line.endsWith('.')).toBe(true)
    }
  })
})
