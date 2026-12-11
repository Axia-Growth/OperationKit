// obj 902838: a bot turn never leaves a deploy promise it cannot keep standing.
import { describe, it, expect, vi } from 'vitest'
import { annotateDeployPromise, promisesDeploy, DEPLOY_PROMISE_NOTE, DEPLOY_PROMISE_RULE } from './deploy-promise.js'

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))
const { cardWakeRules } = await import('../services/agent-chat/card-wakes.js')

describe('promisesDeploy', () => {
  it.each([
    "I'll deploy it on my next wake.",
    'Dev will then run the deploy once checks are green.',
    'I will deploy main after the sync PR merges.',
    "I've queued the deploy.",
    'Deploy runs on the next wake.',
    'We will kick off the deploy tonight.',
  ])('flags %s', t => expect(promisesDeploy(t)).toBe(true))
  it.each([
    'I will not deploy anything.',
    "I can't deploy from a wake; I raised a decision instead.",
    'Deploy #18 finished cleanly (live c7d28e5).',
    'Merged, not live until deployed: the owner deploys.',
    'Pick Deploy now on decision #490 and the server queues it.',
  ])('leaves %s alone', t => expect(promisesDeploy(t)).toBe(false))
})

describe('annotateDeployPromise', () => {
  it('appends the note once when the turn has no deploy tool', () => {
    const a = annotateDeployPromise("I'll deploy on my next wake.", ['my_cards', 'raise_decision'])
    expect(a.flagged).toBe(true)
    expect(a.text.endsWith(DEPLOY_PROMISE_NOTE)).toBe(true)
    expect(annotateDeployPromise(a.text, []).text).toBe(a.text)
  })
  it('leaves the text alone when the turn can deploy, or promises nothing', () => {
    expect(annotateDeployPromise("I'll deploy now.", ['dev_deploy']).flagged).toBe(false)
    expect(annotateDeployPromise('Card #1 is done.', []).flagged).toBe(false)
  })
})

describe('the wake brief says a wake cannot deploy', () => {
  it.each(['chat', 'own_cards'] as const)('%s scope', toolScope => {
    const rules = cardWakeRules({ person: 'Operator', workspace: 'operationkit', cardId: 1, botSlug: 'operation-kit-dev', toolScope })
    expect(rules).toContain(DEPLOY_PROMISE_RULE)
  })
})
