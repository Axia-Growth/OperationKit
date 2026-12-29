import { describe, it, expect, vi } from 'vitest'
import { writeFileSync } from 'node:fs'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

/* obj 905146 — measuring what opening a long conversation costs.

   Not part of the normal run: `CHAT_OPEN_PERF=1 CHAT_OPEN_PERF_OUT=/tmp/out.json npx vitest run AgentChatPage.openperf`
   writes one JSON line. The fake server holds a 400-message conversation and
   answers GET /messages the way the real route does (the newest `limit` rows,
   200 when no limit is asked). Measured per open, from mount to the first
   message bubbles being in the page: requests for messages, the size of that
   answer, the rows drawn and the time. jsdom has no layout or paint, so the
   time is React render + Markdown time only; a real browser adds layout on top. */

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 2, username: 'jordan', role: 'member' }, loading: false }),
}))
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = false
Element.prototype.scrollTo = function scrollTo() {}

const BOT = {
  slug: 'dev', name: 'Operation Kit Dev', description: 'Setup and build help.', avatar: 'OK', colour: 'blue',
  knowledge_folders: [], tools: [], model: null, provider: null,
  version: null, author: 'Test', source: 'file', answered_by: { id: 'demo', model: 'scripted' },
}
const TOTAL = 400
const REPLY = [
  'Here is where things stand on **card #905143**:', '',
  '1. The first part is in review, `ai: pass`.', '2. The second part has a draft PR open.', '3. The third part is running now.', '',
  'What I checked:', '- the board briefing', '- the open cards for this workspace', '- the last three decisions', '',
  '```bash', 'gh pr view 1299 --json mergeStateStatus,statusCheckRollup', '```', '',
  'Next step: I will post the result here when the run ends. [Open card #905143](https://ok.test/o/905143)',
].join('\n')
const row = (id: number) => {
  const kind = id % 4
  if (kind === 1) return { id, role: 'user', content: `Can you check on **part ${id}** and run \`status\`?\n- today\n- before the call`, provider: null, model: null, tool_name: null, meta: null, created_at: '2026-12-27 03:00:00' }
  if (kind === 2) return { id, role: 'tool', content: 'Read the board briefing', provider: null, model: null, tool_name: 'board_briefing', meta: { ok: true, detail: 'x'.repeat(600) }, created_at: '2026-12-27 03:00:01' }
  if (kind === 3) return { id, role: 'tool', content: 'Searched the knowledge base', provider: null, model: null, tool_name: 'search', meta: { ok: true, detail: 'y'.repeat(600) }, created_at: '2026-12-27 03:00:02' }
  return { id, role: 'assistant', content: `${REPLY}\n\n(reply ${id})`, provider: 'demo', model: 'scripted', tool_name: null, meta: null, created_at: '2026-12-27 03:00:03' }
}
const ALL = Array.from({ length: TOTAL }, (_, i) => row(i + 1))
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]

describe.skipIf(!process.env.CHAT_OPEN_PERF)('opening a 400-message conversation (measurement)', () => {
  it('prints requests, payload and time to first messages', async () => {
    const { AgentChatPage } = await import('./AgentChatPage')
    const { setChatCacheScope } = await import('./chat-cache')
    const runs: { ms: number; requests: number; bytes: number; rows: number; bubbles: number }[] = []
    for (let i = 0; i < 8; i++) {
      setChatCacheScope(`perf-${i}`)
      let requests = 0
      let bytes = 0
      let rows = 0
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } })
        if (url === '/api/agent-chat/agents') return json({ agents: [BOT], demo: false, providers: { demo: true }, default_provider: null })
        if (url.includes('/threads')) return json({ threads: [], max_open: 10 })
        if (url.includes('/messages')) {
          const q = new URL(url, 'http://x').searchParams
          const limit = Math.min(200, Number(q.get('limit')) || 200)
          const messages = ALL.slice(-limit)
          const body = JSON.stringify({ messages, drafts: [], cards: [], followups: [], has_older: ALL.length > limit, turn: { running: false, queued: 0 }, reply_threads: {}, thread_activity: [] })
          if (!document.querySelector('[data-testid="threadable-message"]')) {
            requests++
            bytes = new TextEncoder().encode(body).length
            rows = messages.length
          }
          return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        return json({})
      }))
      const host = document.createElement('div')
      document.body.appendChild(host)
      const root = createRoot(host)
      const t0 = performance.now()
      root.render(
        <MemoryRouter initialEntries={['/chat/dev']}>
          <Routes><Route path="/chat/:slug" element={<AgentChatPage />} /></Routes>
        </MemoryRouter>,
      )
      let ms = -1
      for (let n = 0; n < 4000; n++) {
        if (host.querySelector('[data-testid="threadable-message"]')) { ms = performance.now() - t0; break }
        await new Promise(r => setTimeout(r, 0))
      }
      const bubbles = host.querySelectorAll('[data-testid="threadable-message"]').length
      root.unmount()
      host.remove()
      vi.unstubAllGlobals()
      // The first two opens warm the module graph and the JIT; they are not counted.
      if (i >= 2) runs.push({ ms, requests, bytes, rows, bubbles })
    }
    expect(runs.every(r => r.ms > 0)).toBe(true)
    const result = JSON.stringify({
      conversation_messages: TOTAL,
      message_requests_to_first_paint: runs[0].requests,
      messages_in_first_answer: runs[0].rows,
      first_answer_bytes: runs[0].bytes,
      bubbles_drawn: runs[0].bubbles,
      ms_to_first_messages_median: Math.round(median(runs.map(r => r.ms))),
      ms_runs: runs.map(r => Math.round(r.ms)),
    })
    // The test setup quiets console output, so the result also goes to a file when a path is given.
    if (process.env.CHAT_OPEN_PERF_OUT) writeFileSync(process.env.CHAT_OPEN_PERF_OUT, result + '\n')
    console.log('CHAT_OPEN_PERF ' + result)
  }, 120_000)
})
