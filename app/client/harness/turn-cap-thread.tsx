/**
 * Fixture harness for a card thread that hits the per-run turn cap (obj 905406).
 *
 * Not part of the app bundle. No server is involved; every row is sample copy,
 * drawn by the real thread component (GroupedMessages).
 *
 *   npx vite --port 5199  →  http://localhost:5199/harness/turn-cap-thread.html
 *     ?case=before    the messages the server produced before obj 905406
 *     ?case=after     (default) a silent continue while progressing
 *     ?case=stall     the one plain stop line after a real stall
 *     ?case=cost-cap  the one plain stop line at the card cost cap
 */
import { createRoot } from 'react-dom/client'
import type { SessionMessage } from '@operationkit/shared'
import '../src/index.css'
import { GroupedMessages } from '../src/components/SessionMessages'

const which = new URLSearchParams(location.search).get('case') || 'after'
const at = (m: number) => `2026-12-31T19:${String(m).padStart(2, '0')}:00.000Z`
const CAP = 'Reached maximum number of turns (150)'

const work1: SessionMessage[] = [
  { type: 'followup', text: 'Build the weekly report export and open a pull request.', timestamp: at(0) },
  { type: 'assistant', text: 'The export is written and its tests pass. Next: the download button on the report page.', timestamp: at(8) },
]
const work2: SessionMessage[] = [
  { type: 'assistant', text: 'The download button is in place. Pull request opened; waiting for checks.', timestamp: at(15) },
]

const cases: Record<string, { title: string; messages: SessionMessage[] }> = {
  before: {
    title: 'Before obj 905406: red error box and AUTO-CONTINUE text',
    messages: [
      ...work1,
      { type: 'error', text: CAP, timestamp: at(9) },
      { type: 'followup', text: 'AUTO-CONTINUE: your previous turn ran out of its per-spawn turn budget (--max-turns) while you were still making progress — this is a safety cap, not a problem with your work or your account. You have been automatically resumed in the SAME session. Continue exactly where you left off and carry on to completion. No work was lost.', timestamp: at(9) },
      ...work2,
    ],
  },
  after: {
    title: 'After obj 905406: a grey "Continued" divider, nothing else',
    messages: [
      ...work1,
      { type: 'error', text: CAP, timestamp: at(9), turnCap: true },
      { type: 'followup', text: 'Continued', timestamp: at(9), continued: true },
      ...work2,
    ],
  },
  stall: {
    title: 'After obj 905406: stopped on a real stall, one plain line',
    messages: [
      ...work1,
      { type: 'error', text: CAP, timestamp: at(9), turnCap: true },
      { type: 'followup', text: 'Continued', timestamp: at(9), continued: true },
      { type: 'error', text: CAP, timestamp: at(18), turnCap: true },
      { type: 'followup', text: 'Continued', timestamp: at(18), continued: true },
      { type: 'error', text: CAP, timestamp: at(27), turnCap: true },
      { type: 'note', text: 'Stopped: this run reached its turn limit again after 2 continuations in a row with no new progress (no files changed, no tests run, no results written). The card moves to review. Send a message on the card to continue it.', timestamp: at(27) },
    ],
  },
  'cost-cap': {
    title: 'After obj 905406: stopped at the card cost cap, one plain line',
    messages: [
      ...work1,
      { type: 'error', text: CAP, timestamp: at(9), turnCap: true },
      { type: 'note', text: 'Stopped: this card reached its cost cap, so it was not continued after the turn limit. Cost ceiling reached: $50.0000 spent against a $50 ceiling (source: card). The card moves to review. Raise the cap or send a message to continue it.', timestamp: at(9) },
    ],
  },
}
const c = cases[which] || cases.after

createRoot(document.getElementById('root')!).render(
  <div className="mx-auto max-w-3xl space-y-4 p-6" data-testid="harness" data-case={which}>
    <h1 className="text-label text-tertiary">{c.title}</h1>
    <GroupedMessages messages={c.messages} />
  </div>,
)
