import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert } from '../ui'
import { SecretAccessMatrix } from '../secrets/SecretAccessMatrix'
import type { ChatAgentInfo } from './types'

/* Secret access in the agent drawer (obj 902858). It is the ONE secret access
   table (Settings, Secrets) narrowed to this agent, so there is one place and
   one way to change which names an agent can use. It replaced the drawer's own
   editor (obj 901484), whose tick list, addresses and All secrets choice are
   all in the table now.

   Admin only, like the table: the server refuses everyone else. Names only. */
export function AgentSecretAccessPane({ agent, isAdmin, version = 0, onChanged }: {
  agent: ChatAgentInfo
  isAdmin: boolean
  /** Bump to re-read (the agent's workspace list or a switch changed elsewhere). */
  version?: number
  onChanged?: () => void
}) {
  const [first, setFirst] = useState<string | null | undefined>(undefined)
  const [error, setError] = useState('')
  const id = `bot-secret-access-title-${agent.slug}`

  useEffect(() => {
    if (!isAdmin) return
    let live = true
    setError('')
    api.get<{ autonomy?: { workspace?: string | null } } | null>(`/agent-chat/agents/${encodeURIComponent(agent.slug)}/autonomy`)
      .then(r => { if (live) setFirst(r?.autonomy?.workspace ?? null) })
      .catch(err => { if (live) { setFirst(null); setError(err instanceof Error ? err.message : 'Secret access could not be loaded.') } })
    return () => { live = false }
  }, [agent.slug, isAdmin, version])

  return (
    <section aria-labelledby={id} className="flex flex-col gap-2 border-t border-line pt-4" data-testid="agent-secret-access">
      <h4 id={id} className="font-display text-sm font-semibold text-fg-0">Secret access</h4>
      {!isAdmin ? (
        <p className="text-xs text-fg-2">Only an admin can see or change which secrets an agent may use.</p>
      ) : (
        <>
          <p className="text-xs leading-relaxed text-fg-2">
            {agent.name} never sees a value. It names a secret and the server adds the value to one request, only to the address saved
            for that name. This is the same table as Settings, Secrets, showing this agent only.
          </p>
          {error && <Alert tone="alarm">{error}</Alert>}
          {first === undefined && !error && <p className="text-xs text-fg-2">Loading…</p>}
          {first === null && !error && <p className="text-xs text-fg-2">Give this agent a workspace under Workspace access first.</p>}
          {first && <SecretAccessMatrix workspace={first} agent={{ slug: agent.slug, name: agent.name }} version={version} onChanged={onChanged} />}
        </>
      )}
    </section>
  )
}
