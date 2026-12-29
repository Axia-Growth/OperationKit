// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { ErrorLine } from './ChatItems'

// obj 902839: "Dev tried to start a loop … but wrote it as text" is a plain note
// about an action that did not happen, not the red "Couldn't answer" alert.
const row = (content: string, meta: Record<string, unknown> | null) =>
  ({ id: 1, role: 'error', content, provider: 'claude', model: 'm', tool_name: null, meta, images: [], created_at: '2026-12-11 01:00:00' }) as never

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

describe('chat: an action written as text that did not run', () => {
  it('is a plain note with the sentence, not the alert', () => {
    const text = 'Dev tried to start a loop ("Live voice chat"), but wrote it as text instead of running it, so it did not happen. Ask again (or say "try again") and it will be retried.'
    flushSync(() => root.render(<ErrorLine m={row(text, { kind: 'text_tool_not_run', text_tools: ['start_loop'] })} />))
    expect(host.querySelector('[data-testid="text-tool-not-run-line"]')!.textContent).toBe(text)
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(host.textContent).not.toContain("Couldn't answer")
  })
})
