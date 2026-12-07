// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { GroupedMessages } from './SessionMessages'

// obj 902431 — an informational server note for the worker (the CI-cost push
// count) renders as a neutral "Note" card, never the red "Error" card.
describe('session note (obj 902431)', () => {
  it('renders a note as a neutral Note card, not an Error card', () => {
    const html = renderToStaticMarkup(
      <GroupedMessages messages={[{ type: 'note', text: 'Note for the worker: this session ran `git push` 2 times.', timestamp: 't' }]} />,
    )
    expect(html).toContain('data-testid="session-note"')
    expect(html).toContain('>Note<')
    expect(html).toContain('2 times')
    expect(html).not.toContain('>Error<')
    expect(html).not.toContain('flag-blocked')
  })

  it('an error still renders as the red Error card', () => {
    const html = renderToStaticMarkup(<GroupedMessages messages={[{ type: 'error', text: 'boom', timestamp: 't' }]} />)
    expect(html).toContain('>Error<')
  })
})
