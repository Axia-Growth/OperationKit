import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Button } from '../ui'
import type { AgentSecretName, ChatAgentInfo } from './types'

/* The agent's own secrets (obj 903028, multiplayer phase 9, spec §5.6): keys that
   belong to this Team agent, not to the person asking. Names only, never a value:
   the form is write-only (set or replace), and a saved value is never shown again.
   Grants from Secret access are listed too, read-only, so one place says what the
   agent can use. Manager, owner or install admin; the switch on. */

export function AgentOwnSecretsSection({ agent }: { agent: ChatAgentInfo }) {
  const base = `/agent-chat/agents/${encodeURIComponent(agent.slug)}/agent-secrets`
  const [secrets, setSecrets] = useState<AgentSecretName[] | null>(null)
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const apply = (r: unknown) => {
    const v = (r as { secrets?: AgentSecretName[] } | null)?.secrets
    if (Array.isArray(v)) setSecrets(v)
  }

  const load = useCallback(async () => {
    try { apply(await api.get(base)) } catch { setSecrets(null) }
  }, [base])

  useEffect(() => { void load() }, [load])

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try { apply(await fn()) } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work.')
    } finally { setBusy(false) }
  }

  if (secrets === null) return null
  const own = secrets.filter(s => s.source === 'own')
  const grants = secrets.filter(s => s.source === 'grant')
  const input = 'rounded-md border border-line bg-surface-0 px-2 py-1 text-sm text-fg-0'

  return (
    <div className="flex flex-col gap-2 border-t border-line pt-3" data-testid="agent-own-secrets">
      <h5 className="text-sm font-semibold text-fg-0">Secrets</h5>
      <p className="text-xs text-fg-2">
        Keys that belong to this agent, not to whoever asks it. Teammates never see a value; you can replace one at any time.
      </p>
      {error && <Alert tone="alarm">{error}</Alert>}
      <ul className="flex flex-col divide-y divide-line rounded-md border border-line" aria-label="Agent secrets">
        {own.length === 0 && grants.length === 0 && <li className="px-3 py-2 text-xs text-fg-2">None yet.</li>}
        {own.map(s => (
          <li key={`own-${s.name}`} className="flex items-center gap-2 px-3 py-2 text-sm">
            <code className="text-fg-0">{s.name}</code>
            <span className="text-xs text-fg-2">its own{s.updated_at ? ` · saved ${s.updated_at}` : ''}</span>
            <Button size="sm" variant="ghost" className="ml-auto" disabled={busy} onClick={() => { void run(() => api.del(`${base}/${encodeURIComponent(s.name)}`)) }}>Remove</Button>
          </li>
        ))}
        {grants.map(s => (
          <li key={`grant-${s.workspace}-${s.name}`} className="flex items-center gap-2 px-3 py-2 text-sm">
            <code className="text-fg-0">{s.name}</code>
            <span className="text-xs text-fg-2">from Secret access · {s.workspace}</span>
          </li>
        ))}
      </ul>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={e => {
          e.preventDefault()
          void run(async () => {
            const r = await api.put(`${base}/${encodeURIComponent(name.trim())}`, { value })
            setValue('')
            return r
          })
        }}
      >
        <label className="flex flex-col gap-1 text-xs text-fg-2">
          Name
          <input className={input} value={name} onChange={e => setName(e.target.value.toUpperCase())} disabled={busy} placeholder="ACME_API_KEY" autoComplete="off" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-fg-2">
          Value
          <input type="password" className={input} value={value} onChange={e => setValue(e.target.value)} disabled={busy} autoComplete="off" />
        </label>
        <Button size="sm" type="submit" disabled={busy || !name.trim() || !value}>
          {own.some(s => s.name === name.trim()) ? 'Replace' : 'Save'}
        </Button>
      </form>
    </div>
  )
}
