/**
 * The one secret access table for a workspace (obj 902855, L-27 B5 part 3):
 * every agent that may work there against every secret NAME, with the real
 * answer for each cell from the server (the same check the broker makes).
 *
 * Since obj 902858 it is also where one thing is CHANGED: an agent's Secrets
 * switch, its All secrets choice, its own entry for one name, the address
 * confirmed for a name, and whether a card the agent works may hold a name.
 * Every change is one call to the table's own route, which runs the save the
 * older editors used. With `agent` it shows one agent (the agent drawer).
 *
 * Names only. This component never asks for, holds or shows a secret value;
 * the route it reads returns none. Only an admin signed in in the browser
 * reaches the route; the server refuses everyone else.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Button, DataTable, INPUT_CLS, cn, type Column } from '../ui'
import { Select } from '../ui/Select'
import { Switch } from '../ui/Switch'

export interface MatrixCell {
  usable: boolean
  reason: string
  detail: string
  via: string | string[] | null
  card_env: boolean
  /** The agent's own entry for this name, or null. Absent on an older server. */
  grant?: { hosts: string[]; mode: 'read' | 'write' | 'custom' } | null
  card_env_entry?: 'agent' | 'all' | null
}

export interface MatrixAgent {
  slug: string
  name: string
  secrets_switch: { enabled: boolean; is_default: boolean }
  full_access_here: boolean
  all_secrets: { enabled: boolean; mode: 'read' | 'write'; is_default?: boolean }
  usable_count: number
  cells: Record<string, MatrixCell>
}

export interface SecretMatrix {
  workspace: string
  secrets: Array<{ name: string; scope: 'workspace' | 'shared'; needs_host: boolean; confirmed_hosts?: string[]; known_hosts?: string[] }>
  agents: MatrixAgent[]
  card_env_mode: 'migration' | 'enforce'
  agent_workspaces?: string[]
}

interface Props {
  /** The workspace to show. In one agent mode this is only the first pick; the admin can change it. */
  workspace: string
  /** Show ONE agent (the agent drawer) instead of every agent in the workspace. */
  agent?: { slug: string; name: string }
  /** Bumped by the parent after a change elsewhere, so the table is re-read. */
  version?: number
  onChanged?: () => void
  /** Opens the dialog that sets a name's addresses for every agent (Settings, Secrets). */
  onEditForEveryAgent?: (name: string, scope: 'workspace' | 'shared') => void
}

type OwnMode = 'none' | 'read' | 'write' | 'custom'
type AllChoice = 'off' | 'read' | 'write'
const ROWS_STEP = 60
const splitHosts = (s: string) => s.split(/[\s,]+/).map(h => h.trim()).filter(Boolean)
const TOUCH = 'min-h-[44px] sm:min-h-0'

export function SecretAccessMatrix({ workspace: firstWorkspace, agent, version = 0, onChanged, onEditForEveryAgent }: Props) {
  const [picked, setPicked] = useState<string | null>(null)
  const workspace = (agent ? picked : null) ?? firstWorkspace
  const [matrix, setMatrix] = useState<SecretMatrix | null>(null)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [open, setOpen] = useState<{ agent: string; secret: string } | null>(null)
  const [filter, setFilter] = useState('')
  const [limit, setLimit] = useState(ROWS_STEP)
  // The open cell's editor. Text in a box is saved only when the admin presses Save.
  const [ownMode, setOwnMode] = useState<OwnMode>('none')
  const [ownHosts, setOwnHosts] = useState('')
  const [everyHosts, setEveryHosts] = useState('')

  const path = `/agent-chat/workspaces/${encodeURIComponent(workspace)}/secret-matrix`
  const adopt = (r: { matrix?: SecretMatrix } | null) => {
    const m = r?.matrix && Array.isArray(r.matrix.agents) && Array.isArray(r.matrix.secrets) ? r.matrix : null
    setMatrix(m)
    return m
  }

  const load = useCallback(async () => {
    if (!workspace) { setMatrix(null); return }
    setError('')
    try {
      adopt(await api.get<{ matrix?: SecretMatrix } | null>(`${path}${agent ? `?agent=${encodeURIComponent(agent.slug)}` : ''}`))
    } catch (err) {
      setMatrix(null)
      setError(err instanceof Error ? err.message : 'The secret access table could not be loaded.')
    }
  }, [workspace, path, agent?.slug]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { setOpen(null); setNote(''); void load() }, [load, version])

  const setSwitch = async (a: MatrixAgent, enabled: boolean) => {
    setBusy(a.slug)
    setError('')
    setNote('')
    try {
      await api.put(`/agent-chat/agents/${encodeURIComponent(a.slug)}/secret-access/switch`, { workspace, enabled })
      await load()
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Secret access could not be changed.')
    } finally {
      setBusy(null)
    }
  }

  /** One change, one call. The answer carries the fresh table. */
  const change = async (key: string, slug: string, body: Record<string, unknown>, done: string) => {
    setBusy(key)
    setError('')
    setNote('')
    try {
      const r = await api.put<{ matrix?: SecretMatrix; change?: { saved?: { tool_switched_on?: boolean } | null } } | null>(path, { slug, ...body, ...(agent ? { only_agent: agent.slug } : {}) })
      if (!adopt(r)) await load()
      setNote(r?.change?.saved?.tool_switched_on ? `${done} The agent's Use secrets by name tool was switched on so it can use this.` : done)
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The change could not be saved.')
    } finally {
      setBusy(null)
    }
  }

  const shownSecrets = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return (matrix?.secrets ?? []).filter(s => !q || s.name.toLowerCase().includes(q))
  }, [matrix, filter])

  const openCell = (a: MatrixAgent, s: SecretMatrix['secrets'][number]) => {
    const c = a.cells[s.name]
    setNote('')
    setOwnMode(c?.grant ? c.grant.mode : 'none')
    setOwnHosts((c?.grant?.hosts ?? s.known_hosts ?? []).join(', '))
    setEveryHosts((s.confirmed_hosts?.length ? s.confirmed_hosts : s.known_hosts ?? []).join(', '))
    setOpen({ agent: a.slug, secret: s.name })
  }

  if (!workspace) return agent ? <p className="text-xs text-fg-2">Give this agent a workspace under Workspace access first.</p> : null
  const openAgent = open && matrix ? matrix.agents.find(a => a.slug === open.agent) : null
  const openSecret = open && matrix ? matrix.secrets.find(s => s.name === open.secret) : null
  const detail = open && openAgent ? openAgent.cells[open.secret] : null
  const editable = !!detail && detail.grant !== undefined
  const workspaces = agent ? matrix?.agent_workspaces ?? [] : []

  return (
    <div className={cn('flex flex-col gap-2', !agent && 'mt-4')} data-testid="secret-access-matrix">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium text-fg-0">{agent ? `Which secrets ${agent.name} can use in ${workspace}` : `Who can use which secret in ${workspace}`}</h4>
        {agent && workspaces.length > 1 && (
          <span className="flex items-center gap-2 text-xs text-fg-2" data-testid="matrix-workspace">
            Workspace
            <Select value={workspace} onChange={setPicked} aria-label="Workspace for this agent's secret access">
              {workspaces.map(w => <option key={w} value={w}>{w}</option>)}
            </Select>
          </span>
        )}
      </div>
      <p className="text-xs leading-relaxed text-fg-2">
        One row per secret name{agent ? '' : ' and one column per agent'}. Chat is what the agent can use by name in a chat or a wake. Cards is whether a
        card the agent works may hold the name. Press a cell to see why, and to change it. Names only: a value is never shown here or
        anywhere else. Each agent&rsquo;s Secrets switch is its own, and Full access does not change it.
      </p>
      {error && <Alert tone="alarm" title={error} data-testid="secret-access-matrix-error" />}
      {note && <p role="status" className="text-xs text-fg-1" data-testid="secret-access-matrix-note">{note}</p>}
      {!matrix && !error && <p className="text-xs text-fg-3">Loading…</p>}
      {matrix && matrix.agents.length === 0 && (
        <p className="text-xs text-fg-3">{agent ? `${agent.name} may not work in ${matrix.workspace}. Add the workspace under Workspace access first.` : `No agent may work in ${matrix.workspace} yet.`}</p>
      )}
      {matrix && matrix.agents.length > 0 && matrix.secrets.length === 0 && <p className="text-xs text-fg-3">This workspace has no secrets yet.</p>}

      {matrix && matrix.agents.length > 0 && (
        <>
          {/* Each agent's own Secrets switch and All secrets choice. Independent of Full access. */}
          <ul className="divide-y divide-line rounded-md border border-line bg-surface-0" aria-label={`Secrets switch per agent in ${matrix.workspace}`}>
            {matrix.agents.map(a => {
              const all: AllChoice = a.all_secrets.enabled ? a.all_secrets.mode : 'off'
              return (
                <li key={a.slug} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-1" data-testid={`matrix-agent-${a.slug}`}>
                  <span className="min-w-0 text-sm font-medium text-fg-0">{a.name}</span>
                  <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="text-xs text-fg-2">
                      {a.usable_count} usable{a.full_access_here ? ' · has Full access' : ''}
                    </span>
                    <span className="flex items-center gap-2 text-xs text-fg-2" data-testid={`matrix-all-${a.slug}`}>
                      All workspace secrets
                      <Select
                        aria-label={`All workspace secrets for ${a.name} in ${matrix.workspace}`}
                        value={all}
                        disabled={busy !== null}
                        onChange={raw => {
                          const v = raw as AllChoice
                          if (v === all) return
                          void change(`all:${a.slug}`, a.slug, { all_secrets: { enabled: v !== 'off', mode: v === 'write' ? 'write' : 'read' } },
                            v === 'off' ? `${a.name} now uses only the names picked for it.` : `${a.name} can now ${v === 'write' ? 'read and write' : 'read'} with every workspace secret that has an address.`)
                        }}
                      >
                        <option value="off">Only the names I pick</option>
                        <option value="read">Read only</option>
                        <option value="write">Read and write</option>
                      </Select>
                    </span>
                    <Switch
                      checked={a.secrets_switch.enabled}
                      busy={busy === a.slug}
                      disabled={busy !== null && busy !== a.slug}
                      label={a.secrets_switch.enabled ? 'Secrets on' : 'Secrets off'}
                      aria-label={`Secret access for ${a.name} in ${matrix.workspace}`}
                      data-testid={`matrix-switch-${a.slug}`}
                      onChange={next => void setSwitch(a, next)}
                    />
                  </span>
                </li>
              )
            })}
          </ul>
          {matrix.secrets.length > 8 && (
            <input
              type="search"
              className={cn(INPUT_CLS, 'h-11 text-sm sm:h-8 sm:text-xs')}
              placeholder="Find a secret name"
              aria-label="Find a secret name"
              data-testid="matrix-filter"
              value={filter}
              onChange={e => { setFilter(e.target.value); setLimit(ROWS_STEP) }}
            />
          )}
          {matrix.secrets.length > 0 && (
            <DataTable<SecretMatrix['secrets'][number]>
              aria-label={`Secret access in ${matrix.workspace}`}
              rows={shownSecrets.slice(0, limit)}
              rowKey={s => `${s.scope}:${s.name}`}
              mobileTitle={s => <span className="break-all font-mono">{s.name}</span>}
              columns={[
                {
                  key: 'name',
                  header: 'Secret name',
                  hideOnMobile: true,
                  cell: s => (
                    <span data-testid={`matrix-secret-${s.name}`}>
                      <span className="break-all font-mono text-fg-0">{s.name}</span>
                      <span className="block text-xs text-fg-3">{s.scope === 'shared' ? 'Shared' : 'Workspace'}{s.needs_host ? ' · needs an address' : ''}</span>
                    </span>
                  ),
                },
                ...matrix.agents.map((a): Column<SecretMatrix['secrets'][number]> => ({
                  key: a.slug,
                  header: a.name,
                  cell: s => {
                    const c = a.cells[s.name]
                    if (!c) return null
                    const isOpen = open?.agent === a.slug && open.secret === s.name
                    return (
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        aria-label={`${a.name}, ${s.name}: chat ${c.usable ? 'yes' : 'no'}, cards ${c.card_env ? 'yes' : 'no'}. Show why and change it.`}
                        data-testid={`matrix-cell-${a.slug}-${s.name}`}
                        onClick={() => (isOpen ? setOpen(null) : openCell(a, s))}
                        className={cn(
                          'flex min-h-[44px] w-full flex-col justify-center rounded-md px-1.5 text-left text-xs outline-none transition-colors duration-fast hover:bg-surface-3 focus-visible:ring-2 focus-visible:ring-accent/50',
                          isOpen && 'bg-surface-3',
                        )}
                      >
                        <span className={c.usable ? 'text-sig-ok-text' : 'text-fg-2'}>Chat: {c.usable ? 'yes' : 'no'}{c.grant ? ' · picked' : ''}</span>
                        <span className={c.card_env ? 'text-sig-ok-text' : 'text-fg-2'}>Cards: {c.card_env ? 'yes' : 'no'}</span>
                      </button>
                    )
                  },
                })),
              ]}
            />
          )}
          {shownSecrets.length > limit && (
            <div>
              <Button variant="secondary" size="sm" className={TOUCH} data-testid="matrix-more" onClick={() => setLimit(l => l + ROWS_STEP)}>
                Show more names ({shownSecrets.length - limit} left)
              </Button>
            </div>
          )}
        </>
      )}

      {open && detail && openAgent && openSecret && (
        <div className="flex flex-col gap-3 rounded-md border border-line-strong bg-surface-0 px-3 py-3" data-testid="secret-access-matrix-editor">
          <p role="status" className="text-xs leading-relaxed text-fg-1" data-testid="secret-access-matrix-detail">
            <span className="font-medium">{openAgent.name}</span> and <span className="font-mono">{open.secret}</span>. Chat: {detail.detail}{' '}
            Cards: {detail.card_env
              ? matrix?.card_env_mode === 'enforce' ? 'a card this agent works may hold this name (it is on the agent env list).' : 'a card this agent works may hold this name.'
              : 'a card this agent works may not hold this name.'}
          </p>

          {editable && (
            <>
              <div className="flex flex-col gap-1.5" data-testid="matrix-own">
                <p className="text-xs font-medium text-fg-1">Picked for {openAgent.name}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <span data-testid="matrix-own-mode">
                    <Select aria-label={`What ${openAgent.name} may do with ${open.secret}`} value={ownMode} onChange={v => setOwnMode(v as OwnMode)}>
                      <option value="none">Not picked</option>
                      <option value="read">Read only</option>
                      <option value="write">Read and write</option>
                      {detail.grant?.mode === 'custom' && <option value="custom">Keep its own methods</option>}
                    </Select>
                  </span>
                  {ownMode !== 'none' && (
                    <input
                      className={cn(INPUT_CLS, 'h-11 min-w-0 flex-1 basis-40 font-mono text-sm sm:h-8 sm:text-xs')}
                      data-testid="matrix-own-hosts"
                      aria-label={`Address ${open.secret} may be sent to`}
                      placeholder="api.example.com"
                      autoComplete="off"
                      spellCheck={false}
                      value={ownHosts}
                      onChange={e => setOwnHosts(e.target.value)}
                    />
                  )}
                  <Button
                    variant="primary"
                    size="sm"
                    className={TOUCH}
                    loading={busy === 'own'}
                    disabled={busy !== null || (ownMode === 'none' && !detail.grant)}
                    data-testid="matrix-own-save"
                    onClick={() => void change('own', openAgent.slug,
                      { name: open.secret, grant: ownMode === 'none' ? null : { hosts: splitHosts(ownHosts), mode: ownMode } },
                      ownMode === 'none' ? `${open.secret} is no longer picked for ${openAgent.name}.` : `${open.secret} is picked for ${openAgent.name}.`)}
                  >
                    Save
                  </Button>
                </div>
                <p className="text-xs text-fg-2">
                  The address is the exact place this name may be sent, for example api.example.com. An address shown in the box is a
                  suggestion until you press Save.
                  {openSecret.scope === 'workspace' && !(openSecret.known_hosts ?? []).length && (
                    <> This name has no address yet, so the one you save also becomes its address for every agent here that has All workspace secrets.</>
                  )}
                </p>
              </div>

              {openSecret.scope === 'workspace' && (
                <div className="flex flex-col gap-1.5" data-testid="matrix-every">
                  <p className="text-xs font-medium text-fg-1">Address for every agent with All workspace secrets</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      className={cn(INPUT_CLS, 'h-11 min-w-0 flex-1 basis-40 font-mono text-sm sm:h-8 sm:text-xs')}
                      data-testid="matrix-every-hosts"
                      aria-label={`Confirmed address for ${open.secret} in ${workspace}`}
                      placeholder="api.example.com"
                      autoComplete="off"
                      spellCheck={false}
                      value={everyHosts}
                      onChange={e => setEveryHosts(e.target.value)}
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      className={TOUCH}
                      loading={busy === 'every'}
                      disabled={busy !== null || (splitHosts(everyHosts).length === 0 && !(openSecret.confirmed_hosts ?? []).length)}
                      data-testid="matrix-every-save"
                      onClick={() => void change('every', openAgent.slug, { name: open.secret, confirm_hosts: splitHosts(everyHosts) },
                        splitHosts(everyHosts).length ? `The address for ${open.secret} is confirmed for ${workspace}.` : `The confirmed address for ${open.secret} was removed.`)}
                    >
                      {splitHosts(everyHosts).length === 0 && (openSecret.confirmed_hosts ?? []).length ? 'Remove address' : 'Confirm address'}
                    </Button>
                  </div>
                </div>
              )}

              <div className="flex flex-col gap-1" data-testid="matrix-card-env">
                <Switch
                  checked={!!detail.card_env_entry}
                  busy={busy === 'card'}
                  disabled={busy !== null || detail.card_env_entry === 'all'}
                  label={`A card ${openAgent.name} works may hold this name`}
                  data-testid="matrix-card-env-switch"
                  onChange={next => void change('card', openAgent.slug, { name: open.secret, card_env: next },
                    next ? `Cards ${openAgent.name} works may now hold ${open.secret}.` : `Cards ${openAgent.name} works no longer hold ${open.secret}.`)}
                />
                <p className="text-xs text-fg-2">
                  {detail.card_env_entry === 'all'
                    ? 'This name is allowed for every agent. Change that under Agent env access.'
                    : matrix?.card_env_mode === 'enforce'
                      ? 'Cards hold only the names allowed for their agent.'
                      : 'Today cards hold every workspace name. This choice is what stays once only allowed names are passed on.'}
                </p>
              </div>
            </>
          )}

          <div className="flex flex-wrap gap-2">
            {onEditForEveryAgent && (
              <Button variant="secondary" size="sm" className={TOUCH} data-testid="matrix-every-agent" onClick={() => onEditForEveryAgent(open.secret, openSecret.scope)}>
                Addresses for every agent
              </Button>
            )}
            <Button variant="ghost" size="sm" className={TOUCH} onClick={() => setOpen(null)}>Close</Button>
          </div>
        </div>
      )}
    </div>
  )
}
