// obj 902839: which open loop of a bot a chat request is about. Pure matching
// rules; the end-to-end behaviour (card linked, update posted) is in
// agent-chat/loop-tools.test.ts.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Database from 'better-sqlite3'
import { asksForOwnLoop, contentWords, excludedLoopIds, findRelatedOpenLoop, namedLoopIds } from './related.js'

let db: Database.Database
beforeAll(() => {
  db = new Database(':memory:')
  db.exec("CREATE TABLE loops (id INTEGER PRIMARY KEY, title TEXT, state TEXT, workspace TEXT, owner_bot TEXT, goal TEXT NOT NULL DEFAULT '', completed_at TEXT)")
  const ins = db.prepare('INSERT INTO loops (id, title, state, workspace, owner_bot) VALUES (?, ?, ?, ?, ?)')
  ins.run(21, 'Live two-way voice chat with agents', 'open', 'ws', 'dev')
  ins.run(22, 'Knowledge base link cleanup', 'review', 'ws', 'dev')
  ins.run(23, 'Voice chat transcripts in memory', 'closed', 'ws', 'dev')
  ins.run(24, 'Billing page redesign', 'open', 'ws', 'legal')
  ins.run(25, 'Billing page redesign', 'open', 'other', 'dev')
  ins.run(26, 'Phone app login screen', 'open', 'ws', 'dev')
  ins.run(27, 'Phone app login errors', 'open', 'ws', 'dev')
  // obj 904957 — the two real cases of 2026-12-22, and their neighbours.
  const full = db.prepare('INSERT INTO loops (id, title, goal, state, workspace, owner_bot, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
  // L-17: goal met on Dec 11, marked complete and waiting for review.
  full.run(17, 'Every card started from bot chat is linked to an open loop', 'A card a bot files from chat always belongs to an open loop of that bot in the workspace.', 'review', 'gov', 'dev', '2026-12-11T10:00:00.000Z')
  // L-60: the scorecard goal, still open.
  full.run(60, 'Workspace scorecard', 'One scorecard page per workspace shows open goals, cards finished this week and what waits on the owner.', 'open', 'gov', 'dev', null)
  full.run(61, 'Bot chat design polish', 'Bot chat reads cleanly: spacing, readable card text and calmer colours.', 'open', 'gov', 'dev', null)
  full.run(62, 'Dropped export tool', 'CSV export of cards.', 'dropped', 'gov', 'dev', null)
  // Open by state but already stamped complete: its goal is met.
  full.run(63, 'Invoice reminder emails', 'Reminder emails go out for unpaid invoices.', 'open', 'gov', 'dev', '2026-12-20T10:00:00.000Z')
  full.run(64, 'Customer onboarding checklist', 'Every new customer gets the onboarding checklist on day one.', 'open', 'gov', 'dev', null)
})
afterAll(() => db.close())

const find = (requestText: string, namedText = '', ownerBot = 'dev', workspace = 'ws') => findRelatedOpenLoop(db, { ownerBot, workspace, requestText, namedText })

describe('findRelatedOpenLoop', () => {
  it('matches on the loop title\'s content words', () => {
    const r = find('Voice chat with agents should work on phones')
    expect(r).toMatchObject({ id: 21, reason: 'words' })
    expect(r!.shared).toEqual(expect.arrayContaining(['voice', 'chat', 'agent']))
  })
  it('matches a loop the request names, even with no shared words', () => {
    expect(find('Pick a speech vendor', 'for L-22 please')).toMatchObject({ id: 22, reason: 'named' })
    expect(find('loop 22: also redirects')).toMatchObject({ id: 22, reason: 'named' })
  })
  it('never matches a closed loop, another bot\'s loop or another workspace\'s loop', () => {
    expect(find('Voice chat transcripts memory', 'L-23')).toBeNull()
    expect(find('Billing page redesign')).toBeNull()
  })
  it('one shared word or generic work words are not enough', () => {
    expect(find('Fix the chat composer')).toBeNull()
    expect(find('Please make a new loop card for this work')).toBeNull()
  })
  it('two loops matching equally = unsure = null (a new loop opens)', () => {
    expect(find('Phone app login')).toBeNull()
    expect(find('Phone app login screen polish')).toMatchObject({ id: 26 })
  })
  it('two different named loops = unsure', () => {
    expect(find('x', 'L-21 and L-22')).toBeNull()
  })
})

describe('findRelatedOpenLoop: only the same open work (obj 904957)', () => {
  const gov = (requestText: string, namedText = '') => find(requestText, namedText, 'dev', 'gov')

  it('real case L-17: a workspace charter request does not join a complete loop about cards started from bot chat', () => {
    const request = 'Workspace charter: three admin-edited fields, added to bot chat and card worker prompts\nEvery card started from bot chat and every worker prompt carries the workspace charter; cards stay linked to an open loop.'
    expect(gov(request, 'add a workspace charter that every bot chat and card started from chat reads')).toBeNull()
    // Even when the request repeats the loop's whole title, a complete loop is not matched by words.
    expect(gov('Every card started from bot chat is linked to an open loop')).toBeNull()
  })

  it('real case L-60: a design review fixes request does not join the Workspace scorecard loop', () => {
    expect(gov('Design review fixes: readable board cards, labels and navigation\nFix what the design review of the workspace scorecard and board pages found.')).toBeNull()
    expect(gov('Design review fixes for the workspace pages', 'do the design review fixes, the scorecard workspace page included')).toBeNull()
  })

  it('a request that really is the same open work still joins it', () => {
    expect(gov('Workspace scorecard: show cards finished this week')).toMatchObject({ id: 60, reason: 'words' })
    expect(gov('Customer onboarding checklist missing for new customers')).toMatchObject({ id: 64, reason: 'words' })
  })

  it('a named loop still attaches while it is open, and a complete one only when named', () => {
    expect(gov('Design review fixes', 'put this in L-60')).toMatchObject({ id: 60, reason: 'named' })
    expect(gov('Charter wording', 'this belongs to L-17')).toMatchObject({ id: 17, reason: 'named' })
  })

  it('a complete loop is not matched by words: waiting for review, or stamped complete while still open', () => {
    expect(gov('Invoice reminder emails for late payers')).toBeNull()
    expect(gov('Card started from bot chat linked to open loop')).toBeNull()
  })

  it('a dropped or closed loop is never a candidate, even when named', () => {
    expect(gov('Dropped export tool', 'L-62')).toBeNull()
  })

  it('a request that must be its own loop is never attached, named or not', () => {
    expect(gov('Workspace scorecard: show cards finished this week', 'make this its own loop')).toBeNull()
    expect(gov('Workspace scorecard colours', 'open a new loop for this, do not reuse one')).toBeNull()
    expect(gov('Scorecard colours', 'a separate loop please, even though L-60 is close')).toBeNull()
  })

  it('a loop the person says it must not join is never a candidate', () => {
    expect(gov('Workspace scorecard: show cards finished this week', 'not L-60')).toBeNull()
    expect(gov('Workspace scorecard: show cards finished this week', 'do not attach this to L-17 or L-60')).toBeNull()
    expect(gov('Workspace scorecard: show cards finished this week', "this isn't part of loop 60")).toBeNull()
  })

  it('"not L-17, put it in L-60": the excluded loop is skipped and the named one wins', () => {
    expect(gov('Charter wording', 'not L-17, put it in L-60')).toMatchObject({ id: 60, reason: 'named' })
    expect(gov('Charter wording', 'L-60, not L-17')).toMatchObject({ id: 60, reason: 'named' })
  })

  it('the person naming a loop outranks a "not L-n" the bot wrote into the card text', () => {
    expect(gov('Scorecard colours. Not L-60.', 'file it under L-60')).toMatchObject({ id: 60, reason: 'named' })
    // With no word from the person, the card text's own exclusion holds.
    expect(gov('Workspace scorecard: show cards finished this week. Must not join L-60.')).toBeNull()
  })
})

describe('helpers', () => {
  it('excludedLoopIds reads a negation before the loop in the same clause', () => {
    expect(excludedLoopIds('do not attach to L-17 or L-60; L-61 is fine')).toEqual([17, 60])
    expect(excludedLoopIds('separate from loop 17 but part of L-60')).toEqual([17])
    expect(excludedLoopIds('add it to L-21')).toEqual([])
  })
  it('asksForOwnLoop reads "its own loop", "a new loop", "a separate loop"', () => {
    expect(asksForOwnLoop('this must be its own loop')).toBe(true)
    expect(asksForOwnLoop('Open a new loop for the charter')).toBe(true)
    expect(asksForOwnLoop('do not attach it to any loop')).toBe(true)
    expect(asksForOwnLoop('add this to the open loop about voice')).toBe(false)
  })
  it('contentWords drops filler and folds plurals / -ing', () => {
    expect([...contentWords('Please add voice chats for the agents, streaming')]).toEqual(['voice', 'chat', 'agent', 'stream'])
  })
  it('namedLoopIds reads L-21, L 21, loop #21', () => {
    expect(namedLoopIds('see L-21, L 22, loop #23 and loop 24; not LL-5')).toEqual([21, 22, 23, 24])
  })
})
