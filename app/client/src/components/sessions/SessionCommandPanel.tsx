import { useCallback, useEffect, useRef, useState } from 'react'
import { Send } from 'lucide-react'
import { SESSION_COMMAND_MAX_CHARS, type SessionThreadItem, type SessionThreadResponse } from '@operationkit/shared'
import { api } from '../../lib/api'
import { cn } from '../ui'

/* Talk to one of your own sessions from Running work (obj 901868).

   Opens under a row in the Running work list. Reads the last lines said in
   that session (GET /api/sessions/thread) and sends a message into it
   (POST /api/sessions/command). The server holds the wall: same workspace,
   the owner or an install admin, never a card token or agent key, and the hard
   stops (money, credentials, DNS/Access, deploys) are refused there with a
   plain reason that is shown here as-is. No second list, no new delivery path:
   the message lands exactly like one typed on the card page or in the chat. */

/** How often the open panel re-reads the thread so the reply shows up. */
export const SESSION_THREAD_POLL_MS = 4_000

const ROLE_LABEL: Record<SessionThreadItem['role'], string> = { you: 'You', session: 'Session', system: 'Note' }

function isThread(v: unknown): v is SessionThreadResponse {
  const r = v as SessionThreadResponse | null
  return !!r && typeof r === 'object' && Array.isArray(r.items) && typeof r.can_command === 'boolean'
}

function errorText(e: unknown): string {
  const body = (e as { body?: { error?: unknown } } | null)?.body
  if (body && typeof body.error === 'string' && body.error) return body.error
  return e instanceof Error && e.message ? e.message : 'That did not send. Try again.'
}

export function SessionCommandPanel({ workspace, sessionKey, title }: { workspace: string; sessionKey: string; title: string }) {
  const [thread, setThread] = useState<SessionThreadResponse | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const [sentNote, setSentNote] = useState<string | null>(null)
  const alive = useRef(true)
  const scroller = useRef<HTMLDivElement | null>(null)

  const read = useCallback(async () => {
    try {
      const r = await api.get<unknown>(`/sessions/thread?workspace=${encodeURIComponent(workspace)}&key=${encodeURIComponent(sessionKey)}`)
      if (!alive.current) return
      if (isThread(r)) {
        setThread(r)
        setLoadError(null)
      } else {
        setLoadError('That did not load. Try again.')
      }
    } catch (e) {
      if (alive.current) setLoadError(errorText(e))
    }
  }, [workspace, sessionKey])

  useEffect(() => {
    alive.current = true
    void read()
    const t = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void read()
    }, SESSION_THREAD_POLL_MS)
    return () => {
      alive.current = false
      clearInterval(t)
    }
  }, [read])

  const send = async () => {
    const body = text.trim()
    if (!body || sending) return
    setSending(true)
    setSendError(null)
    setSentNote(null)
    try {
      await api.post('/sessions/command', { workspace, key: sessionKey, text: body })
      if (!alive.current) return
      setText('')
      setSentNote('Sent. The reply shows here when it comes.')
      void read()
    } catch (e) {
      if (alive.current) setSendError(errorText(e))
    } finally {
      if (alive.current) setSending(false)
    }
  }

  const items = thread?.items ?? []
  const lastItem = items.length ? `${items.length}:${items[items.length - 1].text.length}` : ''

  // Keep the newest line in view, like a chat.
  useEffect(() => {
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lastItem])
  const canCommand = thread ? thread.can_command : true
  const inputId = `session-command-${sessionKey.replace(/[^a-z0-9]/gi, '-')}`

  return (
    <div data-testid="session-command-panel" data-session-key={sessionKey} className="mx-2 mb-1 mt-0.5 rounded-md border border-line-soft bg-surface-2 p-2">
      <div ref={scroller} className="max-h-48 space-y-1.5 overflow-y-auto" aria-live="polite" aria-label={`Conversation with ${title}`}>
        {!thread && !loadError && <p className="text-xs text-fg-2">Loading…</p>}
        {loadError && !thread && (
          <p data-testid="session-thread-error" className="text-xs text-danger">
            {loadError}
          </p>
        )}
        {thread && items.length === 0 && <p className="text-xs text-fg-2">Nothing said in this session yet.</p>}
        {items.map((it, i) => (
          <div key={i} data-testid="session-thread-item" data-role={it.role} className="text-xs">
            <span className={cn('font-medium', it.role === 'you' ? 'text-accent' : it.role === 'system' ? 'text-warning' : 'text-fg-1')}>{ROLE_LABEL[it.role]}: </span>
            <span className="whitespace-pre-wrap break-words text-fg-0">{it.text}</span>
          </div>
        ))}
      </div>
      {thread && !canCommand ? (
        <p data-testid="session-command-unavailable" className="mt-2 text-xs text-fg-2">
          {thread.note}
        </p>
      ) : (
        <form
          className="mt-2 flex items-end gap-1.5"
          onSubmit={e => {
            e.preventDefault()
            void send()
          }}
        >
          <label htmlFor={inputId} className="sr-only">
            Message to {title}
          </label>
          <textarea
            id={inputId}
            value={text}
            maxLength={SESSION_COMMAND_MAX_CHARS}
            rows={2}
            placeholder="Type a message or command"
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void send()
              }
            }}
            className="min-h-[44px] min-w-0 flex-1 resize-none rounded-md border border-line bg-surface-1 px-2 py-1 text-sm text-fg-0 placeholder:text-fg-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
          />
          <button
            type="submit"
            disabled={sending || !text.trim()}
            aria-label={`Send to ${title}`}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md bg-accent text-accent-fg transition-opacity duration-fast hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-40 sm:h-9 sm:w-9"
          >
            <Send className="h-4 w-4" aria-hidden="true" />
          </button>
        </form>
      )}
      {sendError && (
        <p role="alert" data-testid="session-command-error" className="mt-1 text-xs text-danger">
          {sendError}
        </p>
      )}
      {sentNote && !sendError && (
        <p data-testid="session-command-sent" className="mt-1 text-xs text-fg-2">
          {sentNote}
        </p>
      )}
    </div>
  )
}
