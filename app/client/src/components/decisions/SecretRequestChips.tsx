import { useState } from 'react'
import type { CardSecretRequestState } from '@operationkit/shared'
import { api } from '../../lib/api'
import { Button } from '../ui'

/* obj 902874 — Needs you > Blocked work kept listing "Needs secret" requests that
   were no longer needed (work finished, or the value saved under another name),
   and only a code change could remove them. Each requested name is its own pill;
   the card owner or an admin gets one "Not needed" tap per name, which withdraws
   that request through the existing route. Nothing is typed: a withdraw never
   reads or changes a secret.

   obj 902882 — a name that is already SAVED is never shown as "Needs secret":
   saved but not allowed for the card's agent reads "already saved" with ONE admin
   "Allow" tap (it adds the agent env allow row, then the sweep clears the request);
   a name held under a near name reads "Saved as <name>". No value input here. */

const PILL = 'inline-flex items-center rounded-pill bg-sig-needs-tint px-2 py-0.5 text-caption font-medium text-sig-needs-text'
const PILL_SAVED = 'inline-flex items-center rounded-pill bg-sig-ok-tint px-2 py-0.5 text-caption font-medium text-sig-ok-text'

export function SecretRequestChips({ cardId, names, canWithdraw, states, canAllow = false, bot, onChanged }: {
  cardId: number
  names: string[]
  /** The viewer is an admin or owns the card. The server checks again. */
  canWithdraw: boolean
  /** obj 902882: per name, missing / saved but not allowed / saved under a near name. */
  states?: CardSecretRequestState[]
  /** obj 902882: the viewer may allow the card's agent to use a saved name (admin). The server checks again. */
  canAllow?: boolean
  /** The card's agent, for the button text. */
  bot?: string | null
  /** Called after a request was withdrawn, so the list can reload. */
  onChanged?: () => void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [gone, setGone] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)

  const withdraw = async (name: string) => {
    setBusy(name)
    setError(null)
    try {
      await api.del(`/objectives/${cardId}/needs-secret/${encodeURIComponent(name)}`)
      setGone(g => [...g, name])
      onChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : `Could not withdraw ${name}`)
    } finally {
      setBusy(null)
    }
  }

  const allow = async (name: string) => {
    setBusy(name)
    setError(null)
    try {
      await api.post(`/objectives/${cardId}/needs-secret/${encodeURIComponent(name)}/allow`, {})
      setGone(g => [...g, name])
      onChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : `Could not allow ${name}`)
    } finally {
      setBusy(null)
    }
  }

  const stateOf = new Map((states ?? []).map(st => [st.name, st]))
  const who = bot || 'this agent'
  const shown = names.filter(n => !gone.includes(n))
  return (
    <span data-testid="secret-request-chips" className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      {shown.map(name => (
        <span key={name} data-testid="secret-request" data-name={name} data-state={stateOf.get(name)?.state ?? 'missing'} className="inline-flex items-center gap-1.5">
          {stateOf.get(name)?.state === 'saved_not_allowed' ? (
            <>
              <span className={PILL_SAVED}>{name} is already saved</span>
              {stateOf.get(name)?.alias && (
                <span data-testid="secret-request-alias" className="text-caption text-secondary">the card holds {stateOf.get(name)?.alias}</span>
              )}
              {canAllow && (
                <Button
                  size="xs"
                  variant="primary"
                  data-testid="secret-request-allow"
                  aria-label={`Allow ${who} to use the saved ${name} on card ${cardId}`}
                  disabled={busy !== null}
                  onClick={() => { void allow(name) }}
                >
                  {busy === name ? 'Allowing…' : `Allow ${who} to use it`}
                </Button>
              )}
            </>
          ) : stateOf.get(name)?.state === 'alias' ? (
            <span className={PILL_SAVED} data-testid="secret-request-alias">{name}: saved as {stateOf.get(name)?.alias}</span>
          ) : (
            <span className={PILL}>Needs secret: {name}</span>
          )}
          {canWithdraw && (
            <Button
              size="xs"
              variant="ghost"
              data-testid="secret-request-not-needed"
              aria-label={`${name} is not needed: withdraw this request on card ${cardId}`}
              disabled={busy !== null}
              onClick={() => { void withdraw(name) }}
            >
              {busy === name ? 'Withdrawing…' : 'Not needed'}
            </Button>
          )}
        </span>
      ))}
      {error && <span role="alert" className="text-caption text-sig-bad-text">{error}</span>}
    </span>
  )
}
