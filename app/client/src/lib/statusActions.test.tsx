// @vitest-environment node
/**
 * One action map for the board card and the card viewer (polish F4, obj 900805).
 * Before: the card said "Approve" / "Re-open" where the viewer of the SAME card
 * said "Done" / "Re-Open" / "Force Done". Both now render from STATUS_ACTIONS.
 * obj 902553: the board card shows only its LANE's moves (boardCardActionsFor),
 * a subset with the same labels; the viewer keeps every move.
 */
import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { OBJECTIVE_STATUSES, type Objective, type ObjectiveStatus } from '@operationkit/shared'
import { PreviewCard } from '../preview/PreviewCard'
import { ViewerHeader } from '../components/session-viewer/ViewerHeader'
import { STATUS_ACTIONS, actionStatusOf, boardCardActionsFor, boardCardMenuActionsFor } from './statusActions'

function obj(status: ObjectiveStatus, session_id: string | null = null): Objective {
  return {
    id: 7, title: 'A card', description: '', status, workspace: 'demo', agent_context: 'general',
    session_id, session_count: 0, total_cost_usd: 0, assigned_usernames: [],
    updated_at: new Date().toISOString(), created_at: new Date().toISOString(),
  } as unknown as Objective
}

const noop = () => {}
const buttonLabels = (html: string) =>
  [...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map(m => m[1].replace(/<[^>]+>/g, '').trim()).filter(Boolean)

function cardLabels(o: Objective): string[] {
  const html = renderToStaticMarkup(<PreviewCard objective={o} onOpen={noop} onChangeStatus={noop} />)
  // obj 901080: the #number copy button is not a status move.
  return buttonLabels(html).filter(l => l !== 'View' && l !== 'A card' && !/^#\d+$/.test(l))
}

function viewerLabels(o: Objective): string[] {
  const html = renderToStaticMarkup(
    <ViewerHeader
      objective={o} isActive={false} connState="live" time="" hasActivity={false}
      skillsInvoked={[]} subagentPersonas={[]} subagentWorkers={[]} agentLabel={s => s}
      showBrief={false} setShowBrief={noop} showCorrection={false} setShowCorrection={noop}
      setCorrectionError={noop} correctionSaved={false} onChangeStatus={noop}
      isFull={false} toggleSize={noop} onClose={noop} hideSizeToggle
    />,
  )
  const moves = new Set(Object.values(STATUS_ACTIONS).flat().map(a => a.label))
  // The header renders its actions twice (desktop cluster + mobile row).
  return [...new Set(buttonLabels(html).filter(l => moves.has(l)))]
}

describe('one status-action map', () => {
  it('labels are sentence case and never the old variants', () => {
    const labels = Object.values(STATUS_ACTIONS).flat().map(a => a.label)
    for (const l of labels) expect(l.slice(1)).toBe(l.slice(1).toLowerCase())
    expect(labels).not.toContain('Re-Open')
    expect(labels).not.toContain('Force Done')
    expect(STATUS_ACTIONS.review.map(a => a.label)).toEqual(['Mark done', 'Send back'])
  })

  for (const status of OBJECTIVE_STATUSES) {
    it(`a ${status} card offers only its lane's moves, with the viewer's labels`, () => {
      const o = obj(status)
      const viewer = STATUS_ACTIONS[status].map(a => a.label)
      expect(viewerLabels(o)).toEqual(viewer)
      const card = cardLabels(o)
      const expected: Record<ObjectiveStatus, string[]> = {
        planning: [], queue: [], working: [], ai_review: [],
        // obj 904934: Send back and Mark done are in the card's "…" menu, not on its face.
        review: [], done: ['Reopen'], cancelled: ['Reopen'],
      }
      expect(card).toEqual(expected[status])
      // Never a word the viewer does not use for the same move.
      for (const l of card) expect(viewer).toContain(l)
    })
  }

  it('lane decides the board moves', () => {
    // obj 904934: a card waiting on a person has no move on its face …
    expect(boardCardActionsFor('needs', 'review')).toEqual([])
    expect(boardCardActionsFor('ready', 'review')).toEqual([])
    // … its two moves are in the "…" menu, with the viewer's words.
    expect(boardCardMenuActionsFor('needs').map(a => [a.label, a.target])).toEqual([['Send back', 'working'], ['Mark done', 'done']])
    expect(boardCardMenuActionsFor('ready').map(a => a.label)).toEqual(['Send back', 'Mark done'])
    for (const lane of ['planning', 'working', 'done', null] as const) expect(boardCardMenuActionsFor(lane)).toEqual([])
    expect(boardCardActionsFor('done', 'done').map(a => [a.label, a.target])).toEqual([['Reopen', 'working']])
    expect(boardCardActionsFor(null, 'cancelled').map(a => [a.label, a.target])).toEqual([['Reopen', 'queue']])
    expect(boardCardActionsFor('planning', 'queue')).toEqual([])
    expect(boardCardActionsFor('working', 'review')).toEqual([])
  })

  it('a review card with an agent still on it offers Working moves in both (obj 900669)', () => {
    const o = obj('review', 'sess-1')
    expect(actionStatusOf(o)).toBe('working')
    // It sits in Working, so the board card shows no moves; the viewer offers Working's.
    expect(cardLabels(o)).toEqual([])
    expect(viewerLabels(o)).toEqual(['Mark done'])
  })
})
