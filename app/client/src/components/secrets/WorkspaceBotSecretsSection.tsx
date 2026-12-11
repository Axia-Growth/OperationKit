/**
 * Settings → Secrets → Workspace bot secret access (obj 902736). Global admin only.
 *
 * The frame around the one secret access table: the workspace picker and the
 * one bulk action ("all current + future secrets in this workspace" for every
 * agent there at once). Its own per-agent list was folded into the table
 * (obj 902858): each agent's Secrets switch and All secrets choice live there.
 * Strictly workspace-scoped: never touches another workspace or Shared secrets,
 * and never fetches, stores or displays a secret value — names and counts only.
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Button, SettingsSection } from '../ui'
import { Select } from '../ui/Select'
import { SecretAccessMatrix } from './SecretAccessMatrix'

export interface WorkspaceBotSecretRow {
  slug: string
  name: string
  all_secrets: { enabled: boolean; mode: 'read' | 'write'; is_default?: boolean }
  full_access_here: boolean
  /** obj 902855: the agent's own secret access switch. Absent on an older server (= on). */
  secrets_switch?: { enabled: boolean; is_default?: boolean }
  usable_count: number
  total_count: number
}

export interface WorkspaceSecretAccessOverview {
  workspace: string
  secret_count: number
  needs_host: Array<{ name: string; suggestions: Array<{ host: string; source: string; from?: string }> }>
  bots: WorkspaceBotSecretRow[]
}

interface GrantAllResponse {
  result: {
    workspace: string
    mode: 'read' | 'write'
    granted: string[]
    already_enabled: string[]
    skipped_switched_off: string[]
    hosts_confirmed: string[]
    secret_count: number
  }
  workspace_secret_access: WorkspaceSecretAccessOverview
}

/** Is this agent's secret access switched off here? Full access is not consulted (obj 902855). */
const off = (b: WorkspaceBotSecretRow) => b.secrets_switch?.enabled === false

interface Props {
  organizations: Array<{ slug: string; name: string }>
  selectedWorkspace?: string
  /** Opens the dialog that sets one name's addresses for every agent. */
  onEditForEveryAgent?: (name: string, scope: 'workspace' | 'shared') => void
}

export function WorkspaceBotSecretsSection({ organizations, selectedWorkspace, onEditForEveryAgent }: Props) {
  const [ws, setWs] = useState<string>(selectedWorkspace || organizations[0]?.slug || '')
  const [mode, setMode] = useState<'write' | 'read'>('write')
  const [overview, setOverview] = useState<WorkspaceSecretAccessOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [matrixVersion, setMatrixVersion] = useState(0)

  useEffect(() => {
    if (selectedWorkspace && organizations.some(o => o.slug === selectedWorkspace)) {
      setWs(selectedWorkspace)
    } else if (!ws && organizations[0]?.slug) {
      setWs(organizations[0].slug)
    }
  }, [organizations, selectedWorkspace, ws])

  const load = useCallback(async (targetWs: string) => {
    if (!targetWs) { setOverview(null); return }
    setLoading(true)
    setError('')
    try {
      const r = await api.get<{ workspace_secret_access?: WorkspaceSecretAccessOverview } | null>(
        `/agent-chat/workspaces/${encodeURIComponent(targetWs)}/secret-access`,
      )
      setOverview(r?.workspace_secret_access ?? null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load workspace bot secret access.')
      setOverview(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load(ws) }, [load, ws])

  if (organizations.length === 0) return null

  const grant = async () => {
    if (!ws) return
    setBusyKey('all')
    setError('')
    setNote('')
    try {
      const r = await api.post<GrantAllResponse>(
        `/agent-chat/workspaces/${encodeURIComponent(ws)}/secret-access/grant-all`,
        { mode },
      )
      if (r.workspace_secret_access) setOverview(r.workspace_secret_access)
      setMatrixVersion(v => v + 1)
      const res = r.result
      const modeLabel = res.mode === 'write' ? 'read and write' : 'read only'
      const parts = [
        res.granted.length ? `granted (${modeLabel}) to ${res.granted.length} bot${res.granted.length === 1 ? '' : 's'}` : '',
        res.already_enabled.length ? `${res.already_enabled.length} already enabled` : '',
        res.skipped_switched_off?.length ? `${res.skipped_switched_off.length} skipped (secret access is switched off for them)` : '',
      ].filter(Boolean)
      setNote(parts.length ? `${ws}: ${parts.join(', ')}.` : `${ws}: no eligible bots to update.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not grant secret access.')
    } finally {
      setBusyKey(null)
    }
  }

  const eligibleCount = overview ? overview.bots.filter(b => !off(b)).length : 0
  const enabledCount = overview ? overview.bots.filter(b => !off(b) && b.all_secrets.enabled).length : 0

  return (
    <SettingsSection
      id="workspace-bot-secrets"
      level={3}
      title="Secret access by workspace and agent"
      description="One table of which agent can use which secret, by name, in one workspace, and the place to change it. Agents default to the secrets stored in their own workspace. Each agent has its own Secrets switch, and Full access does not change it. A secret of another workspace is never reachable."
      className="mb-4 rounded-lg border border-line p-4"
    >
      <div data-testid="workspace-bot-secrets">
        {error && <Alert tone="alarm" title={error} className="mb-3" data-testid="workspace-bot-secrets-error" />}
        {note && <Alert tone="info" title={note} className="mb-3" data-testid="workspace-bot-secrets-note" />}

        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Select value={ws} onChange={v => { setNote(''); setWs(v) }} aria-label="Workspace for bot secret access">
            {organizations.map(o => (
              <option key={o.slug} value={o.slug}>{o.name}</option>
            ))}
          </Select>
          <Select
            value={mode}
            onChange={v => setMode(v === 'read' ? 'read' : 'write')}
            aria-label="Workspace secret access mode"
          >
            <option value="write">Read and write (all methods)</option>
            <option value="read">Read only (GET, HEAD)</option>
          </Select>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={busyKey === 'all'}
            disabled={!ws || loading || eligibleCount === 0}
            onClick={() => void grant()}
            data-testid="grant-all-workspace-bots"
          >
            Grant all secrets to every bot
          </Button>
          {overview && !loading && (
            <span className="ml-auto text-xs text-fg-2" data-testid="workspace-bot-secrets-summary">
              {overview.secret_count} workspace {overview.secret_count === 1 ? 'secret' : 'secrets'} · {enabledCount}/{eligibleCount} bots enabled
            </span>
          )}
        </div>

        {loading && !overview && <p className="text-xs text-fg-3">Loading bots…</p>}

        {overview && overview.bots.length === 0 && (
          <p className="text-xs text-fg-3">No bots have access to {overview.workspace} yet.</p>
        )}

        {overview && overview.needs_host.length > 0 && (
          <p className="mt-2 text-xs text-fg-2" data-testid="workspace-bot-secrets-needs-host">
            {overview.needs_host.length} custom {overview.needs_host.length === 1 ? 'key needs' : 'keys need'} an address confirmed once (press its cell in the table below):{' '}
            <span className="font-mono">{overview.needs_host.slice(0, 6).map(h => h.name).join(', ')}</span>
            {overview.needs_host.length > 6 ? ` (+${overview.needs_host.length - 6} more)` : ''}.
          </p>
        )}
        {ws && <SecretAccessMatrix workspace={ws} version={matrixVersion} onChanged={() => void load(ws)} onEditForEveryAgent={onEditForEveryAgent} />}
      </div>
    </SettingsSection>
  )
}
