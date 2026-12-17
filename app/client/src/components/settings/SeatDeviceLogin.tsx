/**
 * CLI sign-in for a Codex / Grok / Google AI (Antigravity) seat. Starts the
 * CLI's own login on the server, scoped to that seat, then:
 *   - device flow (Codex, Grok): shows the approval page + user code and polls
 *     every 3s until the seat is signed in;
 *   - code flow (Google AI, obj 901948): shows the Google sign-in link; after
 *     the owner signs in with the subscription account, Google shows a code,
 *     which is pasted here and typed into the waiting `agy` sign-in.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import { errText } from '../../lib/format'
import { Alert, Button, Input, SectionHeader, Spinner } from '../../components/ui'
import { secondAccountHint } from './SeatAddAccounts'

/** Where each engine's sign-in happens, for the "adding another account" hint. */
const ACCOUNT_SITE: Record<string, string> = { Codex: 'your OpenAI (ChatGPT) account', Grok: 'your Grok account', 'Google AI': 'your Google account' }

export const LOGIN_POLL_MS = 3000

interface StartResponse { ok: boolean; flow?: 'device' | 'code'; url?: string; userCode?: string; error?: string }
interface ModelsReport { listed: string[]; added: string[]; disabled: string[]; error?: string }
interface CodeResponse<S> { ok: boolean; success?: boolean; pending?: boolean; error?: string; seat?: S; models?: ModelsReport }
interface StatusResponse<S> { ok: boolean; success?: boolean; pending?: boolean; url?: string; userCode?: string; error?: string; seat?: S }

export function SeatDeviceLogin<S>({
  seatId,
  engine,
  onSuccess,
  onCancel,
  newAccount = false,
}: {
  seatId: string
  engine: string
  /** A seat just added (not a reconnect): show the "adding another account" hint. */
  newAccount?: boolean
  onSuccess: (seat: S | undefined, models?: ModelsReport) => void
  onCancel: () => void
}) {
  const [flow, setFlow] = useState<'device' | 'code'>('device')
  const [code, setCode] = useState('')
  const [sendingCode, setSendingCode] = useState(false)
  const [codeError, setCodeError] = useState('')
  const [phase, setPhase] = useState<'starting' | 'waiting' | 'error'>('starting')
  const [url, setUrl] = useState<string | null>(null)
  const [userCode, setUserCode] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const alive = useRef(true)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const generation = useRef(0)
  const id = encodeURIComponent(seatId)
  // Held in a ref so a parent re-render never restarts the sign-in.
  const onSuccessRef = useRef(onSuccess)
  onSuccessRef.current = onSuccess

  const stopPolling = () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }

  const poll = useCallback(() => {
    timer.current = setTimeout(async () => {
      if (!alive.current) return
      try {
        const s = await api.post<StatusResponse<S>>(`/admin/seats/${id}/login/status`)
        if (!alive.current) return
        if (s.success) {
          onSuccessRef.current(s.seat, (s as { models?: ModelsReport }).models)
          return
        }
        if (s.url) setUrl(s.url)
        if (s.userCode) setUserCode(s.userCode)
      } catch {
        /* transient; try again on the next tick */
      }
      if (alive.current) poll()
    }, LOGIN_POLL_MS)
  }, [id])

  const start = useCallback(async () => {
    stopPolling()
    const mine = ++generation.current
    setPhase('starting')
    setError('')
    try {
      const r = await api.post<StartResponse>(`/admin/seats/${id}/login/start`, undefined, { timeoutMs: 60_000 })
      if (!alive.current || mine !== generation.current) return
      if (r.ok && r.url) {
        setUrl(r.url)
        setFlow(r.flow === 'code' ? 'code' : 'device')
        setUserCode(r.userCode ?? null)
        setPhase('waiting')
        poll()
      } else {
        setError(r.error || `Could not start the ${engine} sign-in.`)
        setPhase('error')
      }
    } catch (err) {
      if (!alive.current || mine !== generation.current) return
      setError(errText(err, `Could not start the ${engine} sign-in.`))
      setPhase('error')
    }
  }, [id, engine, poll])

  useEffect(() => {
    alive.current = true
    void start()
    return () => {
      alive.current = false
      stopPolling()
    }
  }, [start])

  const copyCode = async () => {
    if (!userCode) return
    try {
      await navigator.clipboard.writeText(userCode)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* clipboard unavailable; the code is on screen */
    }
  }

  const submitCode = async () => {
    const value = code.trim()
    if (!value || sendingCode) return
    setSendingCode(true)
    setCodeError('')
    try {
      const r = await api.post<CodeResponse<S>>(`/admin/seats/${id}/login/code`, { code: value }, { timeoutMs: 60_000 })
      if (!alive.current) return
      if (r.success) {
        stopPolling()
        onSuccessRef.current(r.seat, r.models)
        return
      }
      if (!r.ok) setCodeError(r.error || 'Google did not accept that code.')
    } catch (err) {
      if (alive.current) setCodeError(errText(err, 'Sending the code failed.'))
    } finally {
      if (alive.current) {
        setSendingCode(false)
        setCode('')
      }
    }
  }

  const cancel = () => {
    alive.current = false
    stopPolling()
    onCancel()
  }

  return (
    <div className="space-y-3 rounded-md border border-line bg-surface-1 p-4" aria-live="polite">
      <SectionHeader level={3} title={`Sign in to ${engine}`} className="mb-0" />

      {phase === 'starting' && (
        <div className="flex items-center gap-2 text-sm text-fg-2">
          <Spinner /> Starting the sign-in…
        </div>
      )}

      {phase === 'error' && (
        <div className="space-y-3">
          <Alert tone="alarm" title="Sign-in did not start">{error}</Alert>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => void start()}>Try again</Button>
            <Button variant="ghost" onClick={cancel}>Cancel</Button>
          </div>
        </div>
      )}

      {phase === 'waiting' && (
        <div className="space-y-3">
          <ol className="space-y-3 text-sm text-fg-2">
            <li>
              <span className="text-fg-1">1. Open this page and sign in with the subscription account:</span>
              {url && (
                <a
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-1.5 flex min-h-[44px] items-center break-all rounded-md border border-line bg-surface-2 px-3 font-mono text-sm text-accent-hover underline-offset-2 transition-colors duration-fast ease-out hover:border-line-strong hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                >
                  {url}
                </a>
              )}
              {newAccount && <p className="mt-1.5 text-xs text-fg-3">{secondAccountHint(ACCOUNT_SITE[engine] ?? `your ${engine} account`)}</p>}
            </li>
            {flow === 'code' && (
              <li>
                <label htmlFor={`seat-code-${seatId}`} className="text-fg-1">2. Google then shows a code. Paste it here:</label>
                <form
                  className="mt-1.5 flex flex-wrap items-center gap-2"
                  onSubmit={e => { e.preventDefault(); void submitCode() }}
                >
                  <Input
                    id={`seat-code-${seatId}`}
                    data-testid="seat-auth-code"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    className="flex-1 font-mono"
                    value={code}
                    onChange={e => setCode(e.target.value)}
                    disabled={sendingCode}
                  />
                  <Button type="submit" variant="primary" loading={sendingCode} disabled={!code.trim()}>Finish sign-in</Button>
                </form>
                {codeError && <Alert tone="alarm" className="mt-2" title={codeError} />}
              </li>
            )}
            {userCode && (
              <li>
                <span className="text-fg-1">2. Enter this code when asked:</span>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  <span
                    data-testid="seat-user-code"
                    className="select-all rounded-md border border-line bg-surface-3 px-4 py-2 font-mono text-2xl font-semibold tracking-eyebrow text-fg-0"
                  >
                    {userCode}
                  </span>
                  <Button variant="secondary" onClick={() => void copyCode()}>{copied ? 'Copied' : 'Copy code'}</Button>
                </div>
              </li>
            )}
          </ol>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-sm text-fg-2">
              <Spinner /> {flow === 'code' ? 'Waiting for the code…' : 'Waiting for approval…'}
            </span>
            <Button variant="ghost" onClick={cancel}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  )
}
