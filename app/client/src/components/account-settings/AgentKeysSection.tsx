/**
 * Agent keys — Settings → You (obj 714090).
 * One named, scoped key per Grok Bot / agent, instead of every bot sharing the
 * full-access API key (below it on the page since obj 900745). Done + delete
 * stay a human signature by default.
 *
 * Secrets copy (obj 900745): an agent key never READS a secret value, but that
 * does not make secrets unnecessary — a bot that needs a credential uses a
 * named secret through the secrets broker ({{secret:NAME}}, injected
 * server-side). The old "never reads Settings → Secrets" line read as "this
 * key never needs Secrets", which is wrong. Keep the two ideas separate.
 */
import { useEffect, useState } from 'react'
import { api, ApiError } from '../../lib/api'
import { useConfirm } from '../ui'
// Direct module paths (not the '../ui' barrel) so suites that mock the barrel
// with only useConfirm still render this card.
import { Badge } from '../../components/ui/Badge'
import { Button } from '../../components/ui/Button'
import { Skeleton } from '../../components/ui/Skeleton'
import { cn } from '../../components/ui/cn'
import { SegmentedControl } from '../../components/ui/SegmentedControl'
import { Alert } from '../ui/Alert'
import { Checkbox, Field, Input } from '../ui/Field'
import { SectionHeader } from '../ui/SettingsSection'
import { RowActions } from '../ui/RowActions'
import { EmptyState } from '../ui/EmptyState'
import { Plus } from 'lucide-react'
import { useWorkspaces } from '../../hooks/useWorkspaces'
import { fmtDate } from './helpers'
import {
  AGENT_SCOPES,
  AGENT_SCOPE_DESCRIPTIONS,
  AGENT_SCOPE_WARNINGS,
  BOT_CONTROL_SCOPES,
  DEFAULT_AGENT_SCOPES,
  INHERIT_OWNER_CONNECTORS,
  LEGACY_ALL_CONNECTORS,
  type AgentApiKeyIssued,
  type AgentApiKeySummary,
  type AgentScope,
} from '@operationkit/shared'
import { parseConnectorList, type ConnectorOption } from '../../lib/connectors'

/** All workspaces vs only some: one of two. The workspace chips that follow
    "Only some" are independent toggles and stay aria-pressed buttons. */
const WORKSPACE_REACH = [
  { key: 'all', label: 'All my workspaces' },
  { key: 'some', label: 'Only some' },
]

const CONNECTOR_MODES: { key: ConnectorMode; label: string }[] = [
  { key: 'inherit', label: 'Whatever I can use' },
  { key: 'pick', label: 'Pick specific accounts' },
  { key: 'none', label: 'No connected accounts' },
]

/** The three reach choices: one of three, so a radio-style segmented control
    (UI SDK, obj 900819). Module-level on purpose: declared inside the section
    it remounted on every render and dropped keyboard focus after each arrow.
    The account chips under "pick" stay independent aria-pressed toggles. */
function ModeButtons({ mode, setMode }: { mode: ConnectorMode; setMode: (m: ConnectorMode) => void }) {
  return (
    <SegmentedControl
      label="Connected accounts this key may use"
      items={CONNECTOR_MODES}
      value={mode}
      onChange={k => setMode(k as ConnectorMode)}
      className="mt-1"
    />
  )
}

// obj 902336: board:decide answers the person's decisions as them — a human signature too.
const HUMAN_SIGNATURE: AgentScope[] = ['board:done', 'board:delete', 'board:decide']

/** A key predating the allow-list: it kept its old reach, and should be narrowed. */
function isLegacyAll(connectors: string[] | null): boolean {
  return !!connectors && connectors.includes(LEGACY_ALL_CONNECTORS)
}

/** A key that follows its owner rather than carrying its own list (obj 900303). */
function isInherit(connectors: string[] | null): boolean {
  return !!connectors && connectors.includes(INHERIT_OWNER_CONNECTORS)
}

/** How a key's connector reach is chosen in this UI. */
type ConnectorMode = 'inherit' | 'none' | 'pick'

function modeOf(connectors: string[] | null): ConnectorMode {
  if (isInherit(connectors)) return 'inherit'
  if (isLegacyAll(connectors)) return 'inherit'
  return (connectors ?? []).length === 0 ? 'none' : 'pick'
}

/** The value PATCH/POST should carry for a chosen mode. */
function connectorsFor(mode: ConnectorMode, picked: string[]): string[] {
  if (mode === 'inherit') return [INHERIT_OWNER_CONNECTORS]
  if (mode === 'none') return []
  return picked
}

/**
 * The catalogue load is a three-state. "Nothing connected" and "we could not
 * read your connections" are different sentences, and only one of them is the
 * person's fault to fix here (obj 900303).
 */
type CatalogueState =
  | { kind: 'loading' }
  | { kind: 'ready'; options: ConnectorOption[] }
  | { kind: 'failed'; message: string }

function errorText(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return (err.body as { error?: string })?.error || err.message
  return err instanceof Error ? err.message : fallback
}

export function AgentKeysSection() {
  const [keys, setKeys] = useState<AgentApiKeySummary[] | null>(null)
  const [error, setError] = useState('')
  const [formOpen, setFormOpen] = useState(false)
  const [label, setLabel] = useState('')
  const [scopes, setScopes] = useState<AgentScope[]>([...DEFAULT_AGENT_SCOPES])
  const [restrict, setRestrict] = useState(false)
  const [allowed, setAllowed] = useState<string[]>([])
  const [creating, setCreating] = useState(false)
  const [revoking, setRevoking] = useState<number | null>(null)
  const [issued, setIssued] = useState<AgentApiKeyIssued | null>(null)
  const [copied, setCopied] = useState(false)
  // Connector grants. A new key inherits the owner's authorised connections by
  // default (obj 900303); narrowing it is a deliberate choice, same as before.
  const [catalogue, setCatalogue] = useState<CatalogueState>({ kind: 'loading' })
  const [connectorMode, setConnectorMode] = useState<ConnectorMode>('inherit')
  const [connectors, setConnectors] = useState<string[]>([])
  const [editing, setEditing] = useState<number | null>(null)
  const [draftMode, setDraftMode] = useState<ConnectorMode>('none')
  const [draft, setDraft] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const { confirm, confirmDialog } = useConfirm()
  const { workspaces, labelOf } = useWorkspaces()

  async function reload() {
    try {
      const res = await api.get<{ keys: AgentApiKeySummary[] }>('/auth/agent-keys')
      setKeys(res?.keys ?? [])
    } catch (err) {
      setError(errorText(err, 'Failed to load agent keys'))
      setKeys([])
    }
  }

  useEffect(() => { void reload() }, [])

  // The connector list is just names — it never carries a credential or a
  // connection state we need here. It is a BARE ARRAY on the wire; reading an
  // envelope off it is what used to blank this picker (obj 900303).
  async function loadCatalogue() {
    setCatalogue({ kind: 'loading' })
    try {
      const res = await api.get<unknown>('/connectors')
      setCatalogue({ kind: 'ready', options: parseConnectorList(res).options })
    } catch (err) {
      // A failure is reported, never flattened into "you have none". The person
      // can retry; an auth or server error says which it was.
      setCatalogue({
        kind: 'failed',
        message: errorText(err, 'Could not load your connected accounts.'),
      })
    }
  }

  useEffect(() => { void loadCatalogue() }, [])

  const connectorOptions = catalogue.kind === 'ready' ? catalogue.options : []

  function nameOfConnector(id: string): string {
    if (id === INHERIT_OWNER_CONNECTORS) return 'inherits your access'
    return connectorOptions.find(c => c.id === id)?.name ?? id
  }

  /**
   * The picker body, shared by the create form and the per-key editor so both
   * say the same thing about the same three states.
   */
  function CataloguePicker({
    selected,
    onToggle,
    idPrefix,
  }: { selected: string[]; onToggle: (id: string) => void; idPrefix: string }) {
    if (catalogue.kind === 'loading') {
      return <span className="text-xs text-fg-2">Loading your connected accounts…</span>
    }
    if (catalogue.kind === 'failed') {
      return (
        <Alert
          tone="alarm"
          title={`${catalogue.message} This is not the same as having none — nothing was changed.`}
          action={
            <Button type="button" size="sm" variant="secondary" onClick={() => void loadCatalogue()}>
              Retry
            </Button>
          }
        />
      )
    }
    if (catalogue.options.length === 0) {
      return (
        <span className="text-xs text-fg-2">
          You have not connected any accounts yet — add one in Settings → Integrations.
        </span>
      )
    }
    return (
      <div className="flex flex-wrap gap-2">
        {catalogue.options.map(c => {
          const on = selected.includes(c.id)
          return (
            <button
              key={`${idPrefix}-${c.id}`}
              type="button"
              aria-pressed={on}
              onClick={() => onToggle(c.id)}
              className={cn(
                'min-h-[44px] rounded-full border px-3 text-xs transition-colors duration-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 sm:min-h-[32px]',
                on ? 'border-accent bg-surface-2 font-medium text-accent-hover' : 'border-line text-fg-1 hover:border-line-strong hover:bg-surface-3',
              )}
            >
              {c.name}
            </button>
          )
        })}
      </div>
    )
  }

  function resetForm() {
    setLabel('')
    setScopes([...DEFAULT_AGENT_SCOPES])
    setRestrict(false)
    setAllowed([])
    setConnectorMode('inherit')
    setConnectors([])
  }

  function toggleConnector(id: string) {
    setConnectors(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))
  }

  async function saveConnectors(key: AgentApiKeySummary) {
    setSaving(true)
    setError('')
    try {
      await api.patch(`/auth/agent-keys/${key.id}`, { connectors: connectorsFor(draftMode, draft) })
      setEditing(null)
      await reload()
    } catch (err) {
      setError(errorText(err, 'Could not update connectors'))
    } finally {
      setSaving(false)
    }
  }

  function toggleScope(s: AgentScope) {
    setScopes(prev => (prev.includes(s) ? prev.filter(x => x !== s) : AGENT_SCOPES.filter(x => x === s || prev.includes(x))))
  }

  function toggleWorkspace(slug: string) {
    setAllowed(prev => (prev.includes(slug) ? prev.filter(x => x !== slug) : [...prev, slug]))
  }

  const canCreate = label.trim().length > 0 && scopes.length > 0 && (!restrict || allowed.length > 0)

  async function create() {
    if (!canCreate) return
    setCreating(true)
    setError('')
    setCopied(false)
    try {
      const key = await api.post<AgentApiKeyIssued>('/auth/agent-keys', {
        label: label.trim(),
        scopes,
        workspaces: restrict ? allowed : null,
        connectors: connectorsFor(connectorMode, connectors),
      })
      setIssued(key)
      setFormOpen(false)
      resetForm()
      await reload()
    } catch (err) {
      setError(errorText(err, 'Create failed'))
    } finally {
      setCreating(false)
    }
  }

  async function revoke(key: AgentApiKeySummary) {
    const ok = await confirm({
      title: `Revoke “${key.label}”?`,
      message: 'Anything using this key gets 401 immediately. Other keys keep working.',
      confirmLabel: 'Revoke',
      danger: true,
    })
    if (!ok) return
    setRevoking(key.id)
    setError('')
    try {
      await api.del(`/auth/agent-keys/${key.id}`)
      if (issued?.id === key.id) setIssued(null)
      await reload()
    } catch (err) {
      setError(errorText(err, 'Revoke failed'))
    } finally {
      setRevoking(null)
    }
  }

  async function copy() {
    if (!issued) return
    try {
      await navigator.clipboard.writeText(issued.token)
      setCopied(true)
    } catch {
      setError('Could not copy — select the key and copy it yourself.')
    }
  }

  const active = (keys ?? []).filter(k => !k.revoked_at)
  const revoked = (keys ?? []).filter(k => k.revoked_at)

  return (
    <section className="mt-6 rounded-lg border border-line bg-surface-1 p-5" aria-labelledby="agent-keys-heading">
      <SectionHeader
        headingId="agent-keys-heading"
        className="mb-1"
        title="Agent keys"
        description={
          <>
            One key per bot (MCP). Each is its own identity — cards it creates say who made them — and it can
            only do what you tick. Done and delete stay with you unless you grant them. A new key can
            use the connected accounts you are allowed to use; it never reaches anyone else&rsquo;s and
            never exceeds your own access.
          </>
        }
        actions={
          !formOpen && (
            // One primary per view (polish F5): while a key's editor is open, its Save is the primary.
            <Button variant={editing === null ? 'primary' : 'secondary'} className="shrink-0" leftIcon={<Plus className="h-4 w-4" />} onClick={() => { setFormOpen(true); setIssued(null) }}>
              New agent key
            </Button>
          )
        }
      />
      <p className="mb-4 max-w-prose text-sm leading-relaxed text-fg-2" data-testid="agent-key-secrets-copy">
        Secrets: the key never sees a secret&rsquo;s value. When the bot needs a credential it uses a{' '}
        <span className="text-fg-1">named secret through the secrets broker</span> (
        <span className="font-mono">{'{{secret:NAME}}'}</span>, filled in server-side) — so store those in
        Settings → Secrets under the names the bot asks for.
      </p>

      {error && <Alert tone="alarm" title={error} className="mb-3" />}

      {issued && (
        <div className="mb-4 space-y-2 rounded-md border border-accent/40 bg-surface p-3">
          <p className="text-xs text-fg-1">
            <span className="font-semibold text-fg-0">{issued.label}</span> — copy this now. It will not be shown again.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              readOnly
              aria-label={`API key for ${issued.label}`}
              value={issued.token}
              onFocus={e => e.currentTarget.select()}
              className="font-mono"
            />
            <Button variant="secondary" className="shrink-0" onClick={() => void copy()}>
              {copied ? 'Copied' : 'Copy'}
            </Button>
            <Button variant="ghost" className="shrink-0" onClick={() => setIssued(null)}>
              Done
            </Button>
          </div>
        </div>
      )}

      {formOpen && (
        <form
          className="mb-5 space-y-4 rounded-md border border-line bg-surface-1 p-4"
          onSubmit={e => { e.preventDefault(); void create() }}
        >
          <Field id="agent-key-label" label="Label" className="max-w-xl">
            <Input
              autoFocus
              maxLength={80}
              value={label}
              onChange={e => setLabel(e.target.value)}
              placeholder="Grok: General"
            />
          </Field>

          <fieldset>
            <legend className="text-xs font-medium text-fg-1">What it can do</legend>
            <div className="mt-1 grid gap-1 sm:grid-cols-2">
              {AGENT_SCOPES.map(s => {
                const on = scopes.includes(s)
                return (
                  <Checkbox
                    key={s}
                    checked={on}
                    onChange={() => toggleScope(s)}
                    className={cn(
                      'flex min-h-[44px] rounded-md border px-2.5 py-2 transition-colors duration-base sm:min-h-[44px]',
                      on ? 'border-line-strong bg-surface-2' : 'border-transparent hover:bg-surface-3',
                    )}
                    label={
                      <span className="flex items-center gap-1.5 font-mono text-xs text-fg-0">
                        {s}
                        {HUMAN_SIGNATURE.includes(s) && <Badge tone="amber">human</Badge>}
                        {BOT_CONTROL_SCOPES.includes(s) && <Badge tone="amber">bot control</Badge>}
                      </span>
                    }
                    description={AGENT_SCOPE_DESCRIPTIONS[s]}
                  />
                )
              })}
            </div>
            {scopes.filter(s => AGENT_SCOPE_WARNINGS[s]).map(s => (
              <p key={s} role="note" data-testid={`scope-warning-${s}`} className="mt-2 rounded-md border border-line-strong bg-surface-2 px-2.5 py-2 text-xs text-fg-0">
                <Badge tone="amber">{s}</Badge> {AGENT_SCOPE_WARNINGS[s]}
              </p>
            ))}
            {scopes.some(s => BOT_CONTROL_SCOPES.includes(s)) && (
              <p role="note" className="mt-2 text-xs text-fg-1">
                Warning: agents:admin lets this key turn bots' self-directed wakes on, off and change their level. It works only
                when your own account is an admin. It cannot change a bot's workspace, permissions, secrets or Full access, and it
                cannot wake a bot now.
              </p>
            )}
          </fieldset>

          <fieldset>
            <legend className="text-xs font-medium text-fg-1">Workspaces</legend>
            <SegmentedControl
              label="Workspaces this key may reach"
              items={WORKSPACE_REACH}
              value={restrict ? 'some' : 'all'}
              onChange={k => setRestrict(k === 'some')}
              className="mt-1"
            />
            {restrict && (
              <div className="mt-2 flex flex-wrap gap-2">
                {workspaces.length === 0 && <span className="text-xs text-fg-2">No workspaces visible.</span>}
                {workspaces.map(w => {
                  const on = allowed.includes(w.slug)
                  return (
                    <button
                      key={w.slug}
                      type="button"
                      aria-pressed={on}
                      onClick={() => toggleWorkspace(w.slug)}
                      className={cn(
                        'min-h-[44px] rounded-full border px-3 text-xs transition-colors duration-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 sm:min-h-[32px]',
                        on ? 'border-accent bg-surface-2 font-medium text-accent-hover' : 'border-line text-fg-1 hover:border-line-strong hover:bg-surface-3',
                      )}
                    >
                      {labelOf(w.slug)}
                    </button>
                  )
                })}
              </div>
            )}
          </fieldset>

          <fieldset>
            <legend className="text-xs font-medium text-fg-1">Your connected accounts it may use</legend>
            <p className="mt-1 max-w-prose text-xs text-fg-2">
              A new key follows YOUR access: it can use the connected accounts you are allowed to use,
              and nothing else. Never anyone else&rsquo;s account, never more than you have right now —
              each use is re-checked against your access at that moment, so disconnecting an account or
              narrowing it in Settings → Integrations takes effect immediately, with no key to edit.
            </p>
            <p className="mt-1 max-w-prose text-xs text-fg-2">
              This is about connected accounts only. It does not change what the key can DO on the board
              (that is the tick list above — done and delete still stay with you). Settings → Secrets is
              separate: the key never reads a secret value and only uses named secrets through the secrets
              broker. Tokens are never shown here or handed to the key.
            </p>
            <ModeButtons mode={connectorMode} setMode={setConnectorMode} />
            {connectorMode === 'none' && (
              <p className="mt-2 text-xs text-fg-2">This key will not be able to use any connected account.</p>
            )}
            {connectorMode === 'pick' && (
              <div className="mt-2">
                <CataloguePicker selected={connectors} onToggle={toggleConnector} idPrefix="new" />
              </div>
            )}
          </fieldset>

          <div className="flex flex-wrap gap-2 pt-1">
            <Button type="submit" variant="primary" loading={creating} disabled={!canCreate}>
              Create key
            </Button>
            <Button type="button" variant="ghost" onClick={() => { setFormOpen(false); resetForm() }}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {keys === null ? (
        <div className="space-y-2" aria-busy="true">
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : active.length === 0 && revoked.length === 0 ? (
        <EmptyState
          compact
          title="No agent keys yet"
          description="Make one per outside agent — e.g. “Reporting bot” scoped to one workspace."
          className="rounded-md border border-dashed border-line"
        />
      ) : (
        <ul className="divide-y divide-line-soft rounded-md border border-line">
          {[...active, ...revoked].map(k => (
            <li key={k.id} className={cn('flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between', k.revoked_at && 'opacity-60')}>
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-base font-semibold text-fg-0">{k.label}</span>
                  <span className="font-mono text-xs text-fg-2">cc_live_••••{k.last4}</span>
                  {k.revoked_at && <Badge tone="alarm">revoked</Badge>}
                </div>
                <div className="flex flex-wrap gap-1">
                  {k.scopes.map(s => (
                    <Badge key={s} mono tone={HUMAN_SIGNATURE.includes(s) ? 'amber' : 'neutral'}>{s}</Badge>
                  ))}
                  <Badge tone="info">{k.workspaces ? k.workspaces.map(labelOf).join(', ') : 'all workspaces'}</Badge>
                  {isLegacyAll(k.connectors) ? (
                    <Badge tone="amber">all connectors (legacy)</Badge>
                  ) : isInherit(k.connectors) ? (
                    <Badge tone="info">connectors: follows your access</Badge>
                  ) : (k.connectors ?? []).length === 0 ? (
                    <Badge tone="neutral">no connectors</Badge>
                  ) : (
                    (k.connectors ?? []).map(c => <Badge key={c} tone="info">{nameOfConnector(c)}</Badge>)
                  )}
                </div>
                {!k.revoked_at && editing === k.id && (
                  <div className="space-y-2 rounded-md border border-line bg-surface-1 p-2.5">
                    <p className="text-xs text-fg-2">
                      Which of your connected accounts this key may use. Your own, never anyone else&rsquo;s,
                      and never more than you are allowed right now.
                    </p>
                    {isLegacyAll(k.connectors) && draftMode === 'inherit' && (
                      <p className="text-xs text-fg-2">
                        This key predates the per-key list and currently reaches everything. Saving moves it
                        to following your access, which is re-checked on every use.
                      </p>
                    )}
                    <ModeButtons mode={draftMode} setMode={setDraftMode} />
                    {draftMode === 'none' && (
                      <p className="text-xs text-fg-2">This key will not be able to use any connected account.</p>
                    )}
                    {draftMode === 'pick' && (
                      <CataloguePicker
                        selected={draft}
                        idPrefix={`k${k.id}`}
                        onToggle={id => setDraft(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))}
                      />
                    )}
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="primary" loading={saving} onClick={() => void saveConnectors(k)}>Save</Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
                    </div>
                  </div>
                )}
                <p className="text-xs text-fg-2">
                  Created {fmtDate(k.created_at)} · Last used {k.last_used_at ? fmtDate(k.last_used_at) : 'never'}
                  {k.revoked_at && <> · Revoked {fmtDate(k.revoked_at)}</>}
                </p>
              </div>
              {!k.revoked_at && (
                <div className="flex shrink-0 flex-wrap items-center gap-1 self-start sm:self-center">
                  <Button
                    variant="secondary"
                    size="sm"
                    aria-expanded={editing === k.id}
                    onClick={() => {
                      setEditing(editing === k.id ? null : k.id)
                      setDraftMode(modeOf(k.connectors))
                      setDraft(
                        (k.connectors ?? []).filter(
                          c => c !== LEGACY_ALL_CONNECTORS && c !== INHERIT_OWNER_CONNECTORS,
                        ),
                      )
                    }}
                  >
                    Integrations
                  </Button>
                  {/* Destructive, so behind the row "⋯" menu (still confirms first). */}
                  <RowActions
                    label={`Actions for ${k.label}`}
                    actions={[
                      { label: revoking === k.id ? 'Revoking…' : 'Revoke', onSelect: () => void revoke(k), danger: true, disabled: revoking === k.id },
                    ]}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {confirmDialog}
    </section>
  )
}
