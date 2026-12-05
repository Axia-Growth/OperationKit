import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, isRequestTimeout } from '../../lib/api'
import { HAS_CHAT_PAGE } from '../../lib/optional-pages'
import { Composer } from '../ui'
import { newClientMsgId, sendMayHaveLanded } from '../agent-chat/thread-merge'
import type { AgentsResponse } from '../agent-chat/types'
import { pickRouterBot } from './home-view'

/* The box at the bottom of Needs you (obj 902311, Operator, comment 3): the person
   tells General what they need, and it hands the request to the right
   bot. The line above the box says so. No new route: the words go to the
   existing bot chat (POST /api/agent-chat/agents/:slug/messages, the same send
   the Bots page makes, with its client_msg_id so a retry is never a second
   message), then the Bots page opens on that conversation, where the answer
   lands. An install with no General bot gets a pointer to the Bots page. */

export interface ChatBotsState {
  agents: Array<{ slug: string; name: string }>
  loaded: boolean
}

/** The chat bots this person can talk to (names for loop rows, and the router bot). */
export function useChatBots(): ChatBotsState {
  const [state, setState] = useState<ChatBotsState>({ agents: [], loaded: !HAS_CHAT_PAGE })
  useEffect(() => {
    if (!HAS_CHAT_PAGE) return
    let alive = true
    api
      .get<AgentsResponse>('/agent-chat/agents')
      .then(r => { if (alive) setState({ agents: Array.isArray(r?.agents) ? r.agents : [], loaded: true }) })
      .catch(() => { if (alive) setState({ agents: [], loaded: true }) })
    return () => { alive = false }
  }, [])
  return state
}

/** How long the box waits for the send before opening the chat anyway (the server keeps it). */
export const SEND_WAIT_MS = 8_000

export function ChiefOfStaffBox({ bots }: { bots: ChatBotsState }) {
  const navigate = useNavigate()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const bot = pickRouterBot(bots.agents)

  if (!HAS_CHAT_PAGE) return null
  if (bots.loaded && !bot) {
    return (
      <p data-testid="cos-missing" className="text-body-sm text-secondary">
        There is no General bot on this install yet. Talk to any bot on the{' '}
        <a href="/chat" onClick={e => { if (e.button === 0 && !e.metaKey && !e.ctrlKey) { e.preventDefault(); navigate('/chat') } }} className="text-accent-text hover:underline">Bots page</a>.
      </p>
    )
  }

  const name = bot?.name ?? 'General'
  const send = async () => {
    const msg = text.trim()
    if (!msg || !bot || busy) return
    setBusy(true)
    setError(null)
    const chat = `/chat/${encodeURIComponent(bot.slug)}`
    try {
      await api.post(`/agent-chat/agents/${encodeURIComponent(bot.slug)}/messages`, { text: msg, client_msg_id: newClientMsgId() }, { timeoutMs: SEND_WAIT_MS })
      setText('')
      navigate(chat)
    } catch (e) {
      // A slow reply is not a failed send: the server already holds the message.
      if (isRequestTimeout(e) || sendMayHaveLanded(e)) {
        setText('')
        navigate(chat)
        return
      }
      setError(e instanceof Error && e.message ? e.message : 'Your message did not go through')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div data-testid="cos-box">
      <Composer
        value={text}
        onChange={setText}
        onSubmit={() => void send()}
        to={<span data-testid="cos-to">To {name} · it hands your request to the right bot</span>}
        placeholder={`Tell ${name} what you need…`}
        label={`Message ${name}`}
        disabled={!bot || busy}
      />
      {error && <p role="alert" className="mt-2 text-body-sm text-sig-bad-text">{error}</p>}
    </div>
  )
}
