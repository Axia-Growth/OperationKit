// @vitest-environment jsdom
//
// Settings → Models plain-language help (obj 902148): both explainers render,
// the key phrases stay, and the copy keeps to plain words.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { ModelsHelp, MODEL_CHOICE_HELP, PRIORITY_HELP, PRIORITY_FIELD_HINT } from './ModelsHelp'

describe('ModelsHelp', () => {
  let root: Root
  let container: HTMLDivElement
  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    flushSync(() => root.render(<ModelsHelp />))
  })
  afterEach(() => {
    flushSync(() => root.unmount())
    container.remove()
  })

  it('renders both explainers as expandable panels with their titles', () => {
    const summaries = Array.from(container.querySelectorAll('details > summary')).map(s => s.textContent)
    expect(summaries).toEqual(['How a model is picked for a card', 'What seat Priority means'])
  })

  it('explains how a model is picked', () => {
    const text = container.querySelector(`#${MODEL_CHOICE_HELP.id}`)?.textContent ?? ''
    expect(text).toContain('A model picked on the card always wins')
    expect(text).toContain('Sonnet 5')
    expect(text).toContain('Default model')
    expect(text).toContain('Planner model is used only for the planning step')
    expect(text).toContain('AI reviewer')
    expect(text).toContain('New models pulled from a provider start switched off')
    expect(text).toContain('Gemini 4 Neon shows up in pickers only after a Google AI seat is signed in')
    expect(text).toContain('It cannot be the Default or the Planner')
    expect(text).toContain('never quietly moves to Claude')
  })

  it('explains what Priority means and how failover differs', () => {
    const text = container.querySelector(`#${PRIORITY_HELP.id}`)?.textContent ?? ''
    expect(text).toContain('It is not a rating of the model')
    expect(text).toContain('Lower numbers are tried first')
    expect(text).toContain('fewer sessions running now goes first')
    expect(text).toContain('rests, and the next healthy seat of the same provider takes over')
    expect(text).toContain('"Engine failover" further down is separate, off unless you turn it on, and set per workspace')
    expect(text).toContain('Cards pinned to one provider never move')
    expect(text).toContain('Google AI is never a failover target')
    expect(text).toContain('the card itself keeps its model')
  })

  it('keeps internal jargon out of the copy', () => {
    const all = [...MODEL_CHOICE_HELP.points, ...PRIORITY_HELP.points, PRIORITY_FIELD_HINT].join(' ').toLowerCase()
    for (const word of ['registry', 'grunt', 'failover policy', 'delegator']) {
      expect(all).not.toContain(word)
    }
  })
})
