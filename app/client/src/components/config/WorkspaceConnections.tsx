/**
 * Per-workspace Connections section (GitHub org + PostHog integrations).
 */
import { useState, useEffect, useCallback, type ReactNode, type FormEvent } from 'react'
import { Activity, Check, GitBranch, Plug, Plus, Unplug } from 'lucide-react'
import type { GithubOrgRepo, WorkspaceIntegration } from '@operationkit/shared'
import { Alert, Badge, Button, Field, Input, RowActions, SettingsSection, Skeleton, useConfirm } from '../ui'
import { Select } from '../ui/Select'
import { toast } from '../ui/Toaster'
import { api } from '../../lib/api'

const POSTHOG_HOSTS = [
  { value: 'https://us.i.posthog.com', label: 'US Cloud' },
  { value: 'https://eu.i.posthog.com', label: 'EU Cloud' },
  { value: '__self', label: 'Self-hosted' },
] as const

function ConnectionPanel({
  icon, title, connected, actions, children,
}: { icon: ReactNode; title: string; connected: boolean; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="rounded-md border border-line bg-surface-1 p-3.5">
      <div className="mb-3 flex items-center gap-2">
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md border border-line bg-surface-2 text-fg-2">
          {icon}
        </span>
        <span className="text-sm font-semibold text-fg-0">{title}</span>
        {connected
          ? <Badge tone="verify" className="ml-auto"><Check className="mr-1 inline h-3 w-3" />Connected</Badge>
          : <Badge tone="neutral" className="ml-auto">Not connected</Badge>}
        {actions}
      </div>
      {children}
    </div>
  )
}

function GithubConnect({ slug, integration, onChange, onRepoAdded }: {
  slug: string
  integration: WorkspaceIntegration | undefined
  onChange: () => void
  onRepoAdded: () => void
}) {
  const connected = integration?.status === 'connected'
  const [org, setOrg] = useState('')
  const [tokenVal, setTokenVal] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Org repo picker
  const [showPicker, setShowPicker] = useState(false)
  const [orgRepos, setOrgRepos] = useState<GithubOrgRepo[] | null>(null)
  const [picking, setPicking] = useState<string | null>(null)
  const [pickerError, setPickerError] = useState<string | null>(null)
  const { confirm, confirmDialog } = useConfirm()

  async function connect(e: FormEvent) {
    e.preventDefault()
    setError(null)
    if (!org.trim() || !tokenVal.trim()) { setError('Org and token are required'); return }
    setBusy(true)
    try {
      await api.post(`/admin/workspaces/${slug}/integrations/github`, { org: org.trim(), token: tokenVal.trim() })
      setOrg(''); setTokenVal(''); onChange()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Connection failed')
    } finally { setBusy(false) }
  }

  async function disconnect() {
    if (!(await confirm({
      title: 'Disconnect GitHub?',
      message: 'GitHub will be disconnected from this workspace.',
      confirmLabel: 'Disconnect',
      danger: true,
    }))) return
    try { await api.del(`/admin/workspaces/${slug}/integrations/github`); onChange() }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Disconnect failed') }
  }

  async function openPicker() {
    setShowPicker(s => !s)
    if (orgRepos === null) {
      setPickerError(null)
      try { setOrgRepos(await api.get<GithubOrgRepo[]>(`/admin/workspaces/${slug}/integrations/github/repos`)) }
      catch (e) { setPickerError(e instanceof Error ? e.message : 'Failed to load repos'); setOrgRepos([]) }
    }
  }

  async function pickRepo(repo: GithubOrgRepo) {
    setPicking(repo.full_name)
    try {
      await api.post(`/admin/workspaces/${slug}/repos`, {
        name: repo.name,
        github: repo.full_name,
        stack: repo.language ? [repo.language] : [],
      })
      onRepoAdded()
    } catch (e) {
      setPickerError(e instanceof Error ? e.message : 'Failed to add repo')
    } finally { setPicking(null) }
  }

  return (
    <ConnectionPanel
      icon={<GitBranch className="h-4 w-4" />}
      title="GitHub"
      connected={connected}
      actions={connected ? (
        <RowActions
          label="GitHub connection actions"
          actions={[{ label: 'Disconnect GitHub', icon: <Unplug className="h-3.5 w-3.5" />, danger: true, onSelect: () => void disconnect() }]}
        />
      ) : undefined}
    >
      {confirmDialog}
      {connected ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge mono>{integration?.org}</Badge>
            {integration?.token_last4 && <Badge tone="neutral" mono>token {integration.token_last4}</Badge>}
            {typeof integration?.repo_count === 'number' && (
              <span className="text-fg-3">{integration.repo_count} {integration.repo_count === 1 ? 'repo' : 'repos'}</span>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="md" variant="secondary" leftIcon={<Plus className="h-4 w-4" />} onClick={openPicker}>
              {showPicker ? 'Hide org repos' : 'Add repo from org'}
            </Button>
          </div>
          {showPicker && (
            <div className="rounded-md border border-line bg-surface-2 p-2">
              {orgRepos === null && (
                <div className="space-y-1.5 px-1 py-2">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <Skeleton key={i} className="h-7 w-full rounded-md" />
                  ))}
                </div>
              )}
              {orgRepos && orgRepos.length === 0 && !pickerError && (
                <p className="px-1 py-2 text-xs text-fg-3">No repos found in this org.</p>
              )}
              <div className="max-h-56 space-y-1 overflow-y-auto">
                {orgRepos?.map(r => (
                  <div key={r.full_name} className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-surface-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-fg-1">{r.name}</span>
                        {r.private && <Badge tone="amber">private</Badge>}
                        {r.language && <Badge tone="neutral">{r.language}</Badge>}
                      </div>
                      <div className="truncate font-mono text-xs text-fg-3">{r.full_name}</div>
                    </div>
                    <Button size="sm" variant="secondary" disabled={picking === r.full_name}
                            onClick={() => pickRepo(r)} className="shrink-0">
                      {picking === r.full_name ? 'Adding…' : 'Add'}
                    </Button>
                  </div>
                ))}
              </div>
              {pickerError && <Alert tone="alarm" title={pickerError} className="mt-1" />}
            </div>
          )}
        </div>
      ) : (
        <form onSubmit={connect} className="space-y-3">
          <Field label="GitHub organization" id={`gh-org-${slug}`}>
            <Input placeholder="acme-inc" value={org} onChange={e => setOrg(e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Personal access token" id={`gh-token-${slug}`} hint="Needs the repo and read:org scopes.">
            <Input className="font-mono" type="password"
                   value={tokenVal} onChange={e => setTokenVal(e.target.value)} autoComplete="off" />
          </Field>
          {error && <Alert tone="alarm" title={error} />}
          <Button type="submit" size="md" variant="secondary" disabled={busy} className="w-full sm:w-auto"
                  leftIcon={<Plug className="h-4 w-4" />}>
            {busy ? 'Validating…' : 'Connect GitHub'}
          </Button>
        </form>
      )}
    </ConnectionPanel>
  )
}

function PosthogConnect({ slug, integration, onChange }: {
  slug: string
  integration: WorkspaceIntegration | undefined
  onChange: () => void
}) {
  const connected = integration?.status === 'connected'
  const [hostChoice, setHostChoice] = useState<string>('https://us.i.posthog.com')
  const [selfHost, setSelfHost] = useState('')
  const [projectKey, setProjectKey] = useState('')
  const [personalKey, setPersonalKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { confirm, confirmDialog } = useConfirm()

  async function connect(e: FormEvent) {
    e.preventDefault()
    setError(null)
    const host = hostChoice === '__self' ? selfHost.trim() : hostChoice
    if (!host || !projectKey.trim()) { setError('Host and project API key are required'); return }
    setBusy(true)
    try {
      await api.post(`/admin/workspaces/${slug}/integrations/posthog`, {
        host,
        project_api_key: projectKey.trim(),
        personal_api_key: personalKey.trim() || null,
      })
      setProjectKey(''); setPersonalKey(''); onChange()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Connection failed')
    } finally { setBusy(false) }
  }

  async function disconnect() {
    if (!(await confirm({
      title: 'Disconnect PostHog?',
      message: 'PostHog will be disconnected from this workspace.',
      confirmLabel: 'Disconnect',
      danger: true,
    }))) return
    try { await api.del(`/admin/workspaces/${slug}/integrations/posthog`); onChange() }
    catch (e) { toast.error(e instanceof Error ? e.message : 'Disconnect failed') }
  }

  return (
    <ConnectionPanel
      icon={<Activity className="h-4 w-4" />}
      title="PostHog"
      connected={connected}
      actions={connected ? (
        <RowActions
          label="PostHog connection actions"
          actions={[{ label: 'Disconnect PostHog', icon: <Unplug className="h-3.5 w-3.5" />, danger: true, onSelect: () => void disconnect() }]}
        />
      ) : undefined}
    >
      {confirmDialog}
      {connected ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge mono>{integration?.host}</Badge>
          {integration?.project_api_key_last4 && <Badge tone="neutral" mono>key {integration.project_api_key_last4}</Badge>}
        </div>
      ) : (
        <form onSubmit={connect} className="space-y-3">
          <Field label="PostHog host" id={`ph-host-${slug}`}>
            <Select className="w-full" value={hostChoice} onChange={v => setHostChoice(v)}>
              {POSTHOG_HOSTS.map(h => <option key={h.value} value={h.value}>{h.label}</option>)}
            </Select>
          </Field>
          {hostChoice === '__self' && (
            <Field label="Self-hosted URL" id={`ph-self-${slug}`}>
              <Input className="font-mono" placeholder="https://posthog.your-domain.com"
                     value={selfHost} onChange={e => setSelfHost(e.target.value)} autoComplete="off" />
            </Field>
          )}
          <Field label="Project API key" id={`ph-project-${slug}`}>
            <Input className="font-mono" type="password" placeholder="phc_…"
                   value={projectKey} onChange={e => setProjectKey(e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Personal API key" id={`ph-personal-${slug}`} optional>
            <Input className="font-mono" type="password"
                   value={personalKey} onChange={e => setPersonalKey(e.target.value)} autoComplete="off" />
          </Field>
          {error && <Alert tone="alarm" title={error} />}
          <Button type="submit" size="md" variant="secondary" disabled={busy} className="w-full sm:w-auto"
                  leftIcon={<Plug className="h-4 w-4" />}>
            {busy ? 'Validating…' : 'Connect PostHog'}
          </Button>
        </form>
      )}
    </ConnectionPanel>
  )
}

export function WorkspaceConnections({ slug, onRepoAdded }: { slug: string; onRepoAdded: () => void }) {
  const [integrations, setIntegrations] = useState<WorkspaceIntegration[] | null>(null)

  const load = useCallback(async () => {
    try { setIntegrations(await api.get<WorkspaceIntegration[]>(`/admin/workspaces/${slug}/integrations`)) }
    catch { setIntegrations([]) }
  }, [slug])
  useEffect(() => { void load() }, [load])

  const gh = integrations?.find(i => i.kind === 'github')
  const ph = integrations?.find(i => i.kind === 'posthog')

  return (
    <SettingsSection title="Connections" level={3}>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <GithubConnect slug={slug} integration={gh} onChange={load} onRepoAdded={onRepoAdded} />
        <PosthogConnect slug={slug} integration={ph} onChange={load} />
      </div>
    </SettingsSection>
  )
}
