/**
 * Fixture harness for platform-written chat messages (obj 905145): a completed
 * card and an answered decision, as the bot chat draws them.
 *
 * Not part of the app bundle. No server is involved; every row is sample copy.
 *
 *   npx vite --port 5199  →  http://localhost:5199/harness/completed-card-messages.html
 *     ?case=before  the message text the server wrote before obj 905145
 *     ?case=after   (default) the text it writes now
 */
import { createRoot } from 'react-dom/client'
import type { ChatAgentInfo, ChatMessage } from '@operationkit/shared'
import '../src/index.css'
import { AssistantBubble } from '../src/components/agent-chat/ChatItems'

const before = new URLSearchParams(location.search).get('case') === 'before'
const agent = { slug: 'operation-kit-dev', name: 'Operation Kit Dev', description: '', avatar: 'OK', colour: 'blue' } as unknown as ChatAgentInfo
const PR = 'https://github.com/example/app/pull/1277'
const row = (id: number, content: string, meta: Record<string, unknown>): ChatMessage =>
  ({ id, role: 'assistant', content, provider: null, model: null, tool_name: null, meta, images: [], created_at: '2026-12-27 01:00:00' }) as unknown as ChatMessage

const footer = `\n\n[Open pull request](${PR})\n\n[Open card #904926](https://app.example.com/o/904926)`
const completed = before
  ? 'Card #904926 "Trust table for standing merge rules (PR only)" reached done but reported NO output. Nothing was produced to show you — open the card before treating this as a result.' + footer
  : 'Your job finished — card #904926 "Trust table for standing merge rules (PR only)".\n\nPull request #1277 is merged. The work carried on in [card #904935](https://app.example.com/o/904935) "Finish the trust table", which finished and passed review.\n\nStyle checks, server tests and screenshots are done. CI is green on PR 1277.' + footer
const nothing = before
  ? 'Card #904990 "Silent job" reached done but reported NO output. Nothing was produced to show you — open the card before treating this as a result.\n\n[Open card #904990](https://app.example.com/o/904990)'
  : 'Card #904990 "Silent job" reached done but reported NO output. Nothing was produced to show you. Check the card with the link below before treating this as a result.\n\n[Open card #904990](https://app.example.com/o/904990)'

const rows: { label: string; m: ChatMessage }[] = [
  { label: 'Done card: merged pull request and a continuation card that passed review', m: row(1, completed, { bot_job: 904926, kind: 'completed' }) },
  { label: 'Done card that truly produced nothing', m: row(2, nothing, { bot_job: 904990, kind: 'completed' }) },
  { label: 'Answered decision, answered by a person', m: row(3, 'Decision #2164 answered: Merge it (card #904926)\nNothing deploys.', { kind: 'decision_delivered', decision_id: 2164, objective_id: 904926, ...(before ? {} : { answered_by: 'operator' }) }) },
  { label: 'Answered decision, answered through an assistant key', m: row(4, 'Decision #2165 answered: Deploy now\nType deploy in this chat and I run it.', { kind: 'decision_chat_action', decision_id: 2165, ...(before ? {} : { answered_by: 'operator via key Grok: Assistant' }) }) },
  { label: 'Answered decision with no answerer on record', m: row(5, 'Decision #1679 answered: Show "Goals" on screen\nSettled without asking.', { kind: 'decision_delivered', decision_id: 1679 }) },
]

createRoot(document.getElementById('root')!).render(
  <div className="mx-auto max-w-3xl space-y-6 p-6" data-testid="harness" data-case={before ? 'before' : 'after'}>
    <h1 className="text-label text-tertiary">{before ? 'Before obj 905145' : 'After obj 905145'}</h1>
    {rows.map(r => (
      <section key={r.m.id} className="space-y-2">
        <p className="text-caption text-tertiary">{r.label}</p>
        <AssistantBubble m={r.m} agent={agent} />
      </section>
    ))}
  </div>,
)
