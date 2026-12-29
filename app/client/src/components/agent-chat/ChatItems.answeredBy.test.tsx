// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { AssistantBubble, answeredByName } from './ChatItems'

// obj 905145: a message the platform posted (a job result, an answered
// decision) has no model provider, and the chat printed "Answered by unknown".
// Now it names the person or bot on record, or leaves the line out.
const agent = { slug: 'operation-kit-dev', name: 'Operation Kit Dev', description: '', avatar: 'OK', colour: 'blue' } as never
const row = (over: Record<string, unknown>) =>
  ({ id: 1, role: 'assistant', content: 'Decision #2164 answered: Merge it\nNothing deploys.', provider: null, model: null, tool_name: null, meta: null, images: [], created_at: '2026-12-27 01:00:00', ...over }) as never

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  flushSync(() => root.unmount())
  host.remove()
})

describe('chat: "Answered by" on platform messages (obj 905145)', () => {
  it('an answered decision shows the name of the person who answered', () => {
    flushSync(() => root.render(<AssistantBubble m={row({ meta: { kind: 'decision_delivered', decision_id: 2164, answered_by: 'operator' } })} agent={agent} />))
    expect(host.querySelector('[data-testid="answered-by-name"]')!.textContent).toBe('Answered by operator')
    expect(host.textContent).not.toContain('Answered by unknown')
  })

  it('an answered decision shows a bot (assistant key) answerer by name', () => {
    flushSync(() => root.render(<AssistantBubble m={row({ meta: { kind: 'decision_chat_action', decision_id: 2164, answered_by: 'operator via key Grok: Assistant' } })} agent={agent} />))
    expect(host.querySelector('[data-testid="answered-by-name"]')!.textContent).toBe('Answered by operator via key Grok: Assistant')
  })

  it('no answerer on record: the "Answered by" line is left out, the time stays', () => {
    flushSync(() => root.render(<AssistantBubble m={row({ meta: { kind: 'decision_delivered', decision_id: 2164 } })} agent={agent} />))
    expect(host.querySelector('[data-testid="answered-by-name"]')).toBeNull()
    expect(host.textContent).not.toContain('Answered by')
    expect(host.querySelector('[data-testid="answered-by"]')!.textContent!.trim()).not.toMatch(/^·/)
    expect(host.querySelector('[data-testid="answered-by"]')!.textContent!.trim().length).toBeGreaterThan(0)
  })

  it('a completed-card message from the server never says "Answered by unknown"', () => {
    const content = 'Your job finished — card #904926 "Trust table".\n\nPull request #1277 is merged.\n\n[Open pull request](https://github.com/your-org/operationkit/pull/1277)\n\n[Open card #904926](https://app.example.com/o/904926)'
    flushSync(() => root.render(<AssistantBubble m={row({ content, meta: { bot_job: 904926, kind: 'completed' } })} agent={agent} />))
    expect(host.textContent).not.toContain('unknown')
    expect(host.textContent).not.toContain('Answered by')
    expect(host.querySelector('[data-testid="chat-open-card"]')!.getAttribute('href')).toBe('/o/904926')
    expect(host.querySelector('[data-testid="chat-open-pr"]')!.getAttribute('href')).toBe('https://github.com/your-org/operationkit/pull/1277')
  })

  it('a model answer still names its provider; a stored "unknown" is never printed', () => {
    expect(answeredByName({ provider: 'claude', meta: { provider_label: 'Claude (Anthropic)' } })).toBe('Claude (Anthropic)')
    expect(answeredByName({ provider: 'claude', meta: null })).toBe('claude')
    expect(answeredByName({ provider: null, meta: null })).toBeNull()
    expect(answeredByName({ provider: 'unknown', meta: { answered_by: 'Unknown' } })).toBeNull()
  })
})
