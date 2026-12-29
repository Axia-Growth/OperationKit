/**
 * Connected apps — Settings → API & MCP (obj 900912).
 *
 * Hosted agents (Claude.ai, ChatGPT, …) that this person connected through
 * the MCP OAuth consent screen. Each row is one grant: the permissions and
 * workspaces the person ticked. Disconnect revokes the grant and every token
 * it issued — the app gets 401 on its next call.
 *
 * MCP OAuth is OFF by default. The section first asks GET /api/oauth/status
 * (any signed-in person, answers while off). While it is off the grants route
 * would 404 with `mcp_oauth_disabled`, so it is NOT requested (obj 904936) and
 * the section says sign-in is off; an admin (`can_manage`, the only person
 * GET /api/oauth/settings answers) gets the on/off switch here.
 */
import { useEffect, useState } from 'react'
import { MCP_OAUTH_DISABLED_ERROR, type McpOAuthGrantSummary, type McpOAuthStatus, type McpOAuthSwitchView } from '@operationkit/shared'
import { api, ApiError } from '../../lib/api'
import { useConfirm } from '../ui'
import { Badge } from '../../components/ui/Badge'
import { Skeleton } from '../../components/ui/Skeleton'
import { cn } from '../../components/ui/cn'
import { Alert } from '../ui/Alert'
import { SectionHeader } from '../ui/SettingsSection'
import { RowActions } from '../ui/RowActions'
import { EmptyState } from '../ui/EmptyState'
import { Switch } from '../ui/Switch'
import { Button } from '../ui/Button'
import { CopyButton } from '../ui/CopyButton'
import { Field, Textarea } from '../ui/Field'
import { useWorkspaces } from '../../hooks/useWorkspaces'
import { fmtDate } from './helpers'
import { ScopeName } from './ScopeName'

function errorText(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return (err.body as { error?: string })?.error || err.message
  return err instanceof Error ? err.message : fallback
}

function isOffError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && (err.body as { error?: string } | undefined)?.error === MCP_OAUTH_DISABLED_ERROR
}

export function ConnectedAppsSection() {
  const [grants, setGrants] = useState<McpOAuthGrantSummary[] | null>(null)
  const [error, setError] = useState('')
  const [revoking, setRevoking] = useState<number | null>(null)
  /** MCP OAuth is switched off on this install (the default). */
  const [off, setOff] = useState(false)
  /** The status or the list could not be read: say so and offer a retry, never a blank area. */
  const [loadFailed, setLoadFailed] = useState(false)
  /** The on/off switch — only an admin gets it (403 for everyone else → null). */
  const [sw, setSw] = useState<McpOAuthSwitchView | null>(null)
  const [switching, setSwitching] = useState(false)
  /** The admin's draft of the callback-host allow-list, one host per line. */
  const [hostsDraft, setHostsDraft] = useState<string | null>(null)
  const [savingHosts, setSavingHosts] = useState(false)
  const { confirm, confirmDialog } = useConfirm()
  const { labelOf } = useWorkspaces()

  async function reload() {
    setError('')
    setLoadFailed(false)
    // Is it on? Asked first, so the grants request (a 404 while off) is never
    // sent for an install that has sign-in turned off.
    let status: McpOAuthStatus
    try {
      const res = await api.get<McpOAuthStatus>('/oauth/status')
      if (!res || typeof res.enabled !== 'boolean') throw new Error('Could not check whether sign-in for hosted AI apps is turned on')
      status = res
    } catch (err) {
      setSw(null)
      setOff(false)
      setGrants([])
      setLoadFailed(true)
      setError(errorText(err, 'Could not check whether sign-in for hosted AI apps is turned on'))
      return
    }
    // The switch itself is admin-only; nobody else asks for it.
    if (status.can_manage) {
      void api.get<McpOAuthSwitchView>('/oauth/settings').then(v => setSw(v ?? null), () => setSw(null))
    } else {
      setSw(null)
    }
    if (!status.enabled) {
      setOff(true)
      setGrants([])
      return
    }
    try {
      const res = await api.get<{ grants: McpOAuthGrantSummary[] }>('/oauth/grants')
      setOff(false)
      setGrants(res?.grants ?? [])
    } catch (err) {
      // Switched off between the two requests: same message as off.
      if (isOffError(err)) {
        setOff(true)
        setGrants([])
      } else {
        setOff(false)
        setGrants([])
        setLoadFailed(true)
        setError(errorText(err, 'Could not load connected apps'))
      }
    }
  }

  async function setEnabled(enabled: boolean) {
    if (!enabled) {
      const ok = await confirm({
        title: 'Turn off sign-in for hosted AI apps?',
        message: 'Every connected app stops working straight away. Connections are kept and work again if you turn it back on; disconnect an app to end it for good.',
        confirmLabel: 'Turn off',
        danger: true,
      })
      if (!ok) return
    }
    setSwitching(true)
    setError('')
    try {
      const v = await api.put<McpOAuthSwitchView>('/oauth/settings', { enabled })
      setSw(v)
      await reload()
    } catch (err) {
      setError(errorText(err, 'Could not change the setting'))
    } finally {
      setSwitching(false)
    }
  }

  async function saveHosts() {
    if (hostsDraft === null) return
    setSavingHosts(true)
    setError('')
    try {
      const redirect_uris = hostsDraft.split(/[\s,]+/).map(h => h.trim()).filter(Boolean)
      const v = await api.put<McpOAuthSwitchView>('/oauth/settings', { redirect_uris })
      setSw(v)
      setHostsDraft(null)
    } catch (err) {
      setError(errorText(err, 'Could not save the allowed return addresses'))
    } finally {
      setSavingHosts(false)
    }
  }

  useEffect(() => { void reload() }, [])

  async function revoke(g: McpOAuthGrantSummary) {
    const ok = await confirm({
      title: `Disconnect ${g.client_name}?`,
      message: 'It loses access straight away. To use it again, connect it from the app and approve it here.',
      confirmLabel: 'Disconnect',
      danger: true,
    })
    if (!ok) return
    setRevoking(g.id)
    setError('')
    try {
      await api.del(`/oauth/grants/${g.id}`)
      await reload()
    } catch (err) {
      setError(errorText(err, 'Disconnect failed'))
    } finally {
      setRevoking(null)
    }
  }

  const active = (grants ?? []).filter(g => !g.revoked_at)
  const ended = (grants ?? []).filter(g => g.revoked_at)

  return (
    <section className="mt-6 rounded-lg border border-line bg-surface-1 p-5" aria-labelledby="connected-apps-heading" data-testid="connected-apps">
      <SectionHeader
        headingId="connected-apps-heading"
        className="mb-1"
        title="Connected apps"
        description={
          <>
            Hosted AI apps such as Claude or ChatGPT that you connected with your sign-in instead of a key.
            Each one acts as you, limited to the workspaces and permissions you approved.
          </>
        }
      />
      {sw && (
        <div className="mb-4 rounded-md border border-line p-3" data-testid="mcp-oauth-switch">
          <Switch
            checked={sw.enabled}
            onChange={v => void setEnabled(v)}
            busy={switching}
            disabled={sw.locked_by_env || (!sw.enabled && !sw.issuer)}
            label={<span className="font-medium text-fg-0">Let hosted AI apps sign in (MCP OAuth)</span>}
          />
          <p className="mt-1 max-w-prose text-xs leading-relaxed text-fg-2">
            Admins only. Off by default. While it is off, apps cannot register or sign in, and any app already
            connected is refused. Changes are logged.
            {sw.locked_by_env && (
              <> Set by the server: <span className="font-mono">{sw.env_var}</span> decides this, not the switch.</>
            )}
          </p>
          {!sw.issuer && (
            <Alert tone="amber" className="mt-3" title="Set this install's public URL first" data-testid="mcp-oauth-no-issuer">
              Apps sign in against the site&rsquo;s public address, so this stays unavailable until one is configured
              (<span className="font-mono">CC_PUBLIC_URL</span> or <span className="font-mono">OK_DOMAIN</span> on the server).
            </Alert>
          )}
          {sw.mcp_url && (
            <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-fg-1" data-testid="mcp-oauth-url">
              <span>Connector URL:</span>
              <span className="break-all font-mono text-fg-0">{sw.mcp_url}</span>
              <CopyButton value={sw.mcp_url} size="sm" />
            </div>
          )}
          <div className="mt-3" data-testid="mcp-oauth-hosts">
            <Field
              label="Allowed sign-in return addresses"
              hint="An app may only send people back to one of these exact https addresses (one per line, matched character for character). Default: the Claude (claude.ai, claude.com) and ChatGPT connector callbacks."
            >
              <Textarea
                rows={3}
                className="font-mono text-sm"
                value={hostsDraft ?? (sw.redirect_uris ?? []).join('\n')}
                onChange={e => setHostsDraft(e.target.value)}
              />
            </Field>
            {hostsDraft !== null && (
              <div className="mt-2 flex gap-2">
                <Button size="sm" onClick={() => void saveHosts()} loading={savingHosts}>Save addresses</Button>
                <Button size="sm" variant="ghost" onClick={() => setHostsDraft(null)}>Cancel</Button>
              </div>
            )}
          </div>
        </div>
      )}

      {!off && !loadFailed && (
        <p className="mb-4 max-w-prose text-sm leading-relaxed text-fg-2">
          To connect one, add this site&rsquo;s MCP address (it ends in <span className="font-mono">/api/mcp</span>) as a
          custom connector in the app and sign in when it asks.
        </p>
      )}

      {error && (
        <Alert tone="alarm" title={loadFailed ? 'Connected apps could not be loaded' : error} className="mb-3" data-testid="connected-apps-error">
          {loadFailed && (
            <>
              <span className="block">{error}</span>
              <Button size="sm" variant="secondary" className="mt-2" onClick={() => void reload()}>Try again</Button>
            </>
          )}
        </Alert>
      )}

      {loadFailed ? null : off ? (
        <Alert tone="info" title="MCP sign-in (OAuth) is turned off on this install" data-testid="mcp-oauth-off">
          {sw
            ? <>Hosted AI apps such as Claude or ChatGPT cannot connect with a sign-in until it is on. Turn on the switch above to allow it.</>
            : <>Hosted AI apps such as Claude or ChatGPT cannot connect with a sign-in. An admin turns it on in Settings → API &amp; MCP → Connected apps. Until then, connect apps with an API key.</>}
        </Alert>
      ) : grants === null ? (
        <div className="space-y-2" aria-busy="true">
          <Skeleton className="h-14 w-full" />
        </div>
      ) : grants.length === 0 ? (
        <EmptyState
          compact
          title="No connected apps"
          description="Apps you approve on the sign-in screen show up here, and you can disconnect them any time."
          className="rounded-md border border-dashed border-line"
        />
      ) : (
        <ul className="divide-y divide-line-soft rounded-md border border-line">
          {[...active, ...ended].map(g => (
            <li key={g.id} className={cn('flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between', g.revoked_at && 'opacity-60')}>
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-base font-semibold text-fg-0">{g.client_name}</span>
                  {g.client_uri && <span className="text-xs text-fg-2">{(() => { try { return new URL(g.client_uri).host } catch { return '' } })()}</span>}
                  {g.revoked_at && <Badge tone="alarm">disconnected</Badge>}
                </div>
                <div className="flex flex-wrap gap-1">
                  {g.scopes.map(s => (
                    <Badge key={s} tone={s === 'board:done' || s === 'board:delete' ? 'amber' : 'neutral'}><ScopeName scope={s} /></Badge>
                  ))}
                  <Badge tone="info">{g.workspaces.map(labelOf).join(', ') || 'no workspaces'}</Badge>
                </div>
                <p className="text-xs text-fg-2">
                  Connected {fmtDate(g.created_at)} · Last used {g.last_used_at ? fmtDate(g.last_used_at) : 'never'}
                  {g.revoked_at && <> · Disconnected {fmtDate(g.revoked_at)}</>}
                </p>
              </div>
              {!g.revoked_at && (
                <div className="flex shrink-0 items-center self-start sm:self-center">
                  <RowActions
                    label={`Actions for ${g.client_name}`}
                    actions={[
                      { label: revoking === g.id ? 'Disconnecting…' : 'Disconnect', onSelect: () => void revoke(g), danger: true, disabled: revoking === g.id },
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
