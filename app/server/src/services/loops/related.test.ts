// obj 902839: which open loop of a bot a chat request is about. Pure matching
// rules; the end-to-end behaviour (card linked, update posted) is in
// agent-chat/loop-tools.test.ts.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import Database from 'better-sqlite3'
import { contentWords, findRelatedOpenLoop, namedLoopIds } from './related.js'

let db: Database.Database
beforeAll(() => {
  db = new Database(':memory:')
  db.exec("CREATE TABLE loops (id INTEGER PRIMARY KEY, title TEXT, state TEXT, workspace TEXT, owner_bot TEXT)")
  const ins = db.prepare('INSERT INTO loops (id, title, state, workspace, owner_bot) VALUES (?, ?, ?, ?, ?)')
  ins.run(21, 'Live two-way voice chat with agents', 'open', 'ws', 'dev')
  ins.run(22, 'Knowledge base link cleanup', 'review', 'ws', 'dev')
  ins.run(23, 'Voice chat transcripts in memory', 'closed', 'ws', 'dev')
  ins.run(24, 'Billing page redesign', 'open', 'ws', 'legal')
  ins.run(25, 'Billing page redesign', 'open', 'other', 'dev')
  ins.run(26, 'Phone app login screen', 'open', 'ws', 'dev')
  ins.run(27, 'Phone app login errors', 'open', 'ws', 'dev')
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

describe('helpers', () => {
  it('contentWords drops filler and folds plurals / -ing', () => {
    expect([...contentWords('Please add voice chats for the agents, streaming')]).toEqual(['voice', 'chat', 'agent', 'stream'])
  })
  it('namedLoopIds reads L-21, L 21, loop #21', () => {
    expect(namedLoopIds('see L-21, L 22, loop #23 and loop 24; not LL-5')).toEqual([21, 22, 23, 24])
  })
})
