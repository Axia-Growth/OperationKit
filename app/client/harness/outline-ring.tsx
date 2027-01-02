/**
 * Fixture harness for obj 905442: proves the open-thread ring on a chat
 * message row actually draws an outline (computed outline-style !== none).
 *
 * Not part of the app bundle. No server is involved; the row is the real
 * ThreadableMessage component from MessageRow.tsx, rendered with open=true
 * so the 'bg-accent/5 outline outline-1 outline-offset-4 outline-accent/40'
 * classes in MessageRow.tsx apply — same component, same cn(), same
 * Tailwind CSS the running app serves.
 *
 *   npx vite --port 5199  →  http://localhost:5199/harness/outline-ring.html
 */
import { createRoot } from 'react-dom/client'
import type { ChatAgentInfo, ChatMessage } from '../src/components/agent-chat/types'
import '../src/index.css'
import { MessageRow, ThreadableMessage } from '../src/components/agent-chat/MessageRow'

const agent: ChatAgentInfo = {
  slug: 'demo',
  name: 'Demo',
  description: '',
  avatar: '',
  colour: 'blue',
  knowledge_folders: [],
  tools: [],
  model: null,
  provider: null,
  version: null,
  author: null,
  source: 'installed',
  answered_by: { id: 'anthropic', model: null },
} as unknown as ChatAgentInfo

const m: ChatMessage = {
  id: 1,
  role: 'assistant',
  content: 'This is the message whose thread is open, so its row should show the outline ring.',
  provider: null,
  model: null,
  tool_name: null,
  meta: null,
  created_at: '2027-01-01 00:00:00',
}

createRoot(document.getElementById('root')!).render(
  <div className="mx-auto max-w-3xl space-y-4 p-6" data-testid="harness">
    <h1 className="text-label text-tertiary">obj 905442: open-thread ring (data-testid=threadable-message)</h1>
    <ThreadableMessage m={m} open={true} alwaysShowAction={true} onReply={() => {}}>
      <MessageRow
        m={m}
        agent={agent}
        onSend={async () => {}}
        onDiscard={async () => {}}
        onSave={async () => {}}
      />
    </ThreadableMessage>
  </div>,
)
