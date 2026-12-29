import { useEffect, useState } from 'react'
import {
  AUTONOMY_LEVELS,
  AUTONOMY_LEVEL_HELP,
  AUTONOMY_LEVEL_LABELS,
  AUTONOMY_NEVER_INCLUDED,
  AUTONOMY_SWITCHES,
  AUTONOMY_SWITCH_LABELS,
  type AutonomyLevel,
  type AutonomyResponse,
  type AutonomySecretsInfo,
  type AutonomyView,
} from '@operationkit/shared'
import { api } from '../../lib/api'
import { Alert, Badge, Button, INPUT_CLS, cn } from '../ui'
import { Switch } from '../ui/Switch'
import type { ChatAgentInfo } from './types'
import { AutonomyLinks } from '../settings/AutonomyLinks'

/* Autonomy (obj 902855, L-27 B5). ONE place that says how much this agent does
   by itself in a workspace, as three levels in plain words:

     Ask first               every switch off (the default)
     Work autonomously       scheduled wakes + Full access
     Auto-ship routine work  the above + Full Auto + a merge approval

   A level is not a new permission. It is a name for a set of the switches that
   already exist (Scheduled wakes, Full access, Full Auto, Approve on my behalf).
   The server works the level out from those switches every time, and choosing
   one flips only the switches that differ, through each switch's own checks and
   its own change log. Switches that match no level show as Custom, untouched.

   Secrets sit BESIDE the ladder with their own switch: no level turns secret
   access on, and no level takes it away. Connected accounts are each person's
   own, so they are shown as a pointer, not a switch.

   Only an admin signed in in the browser can change anything here; the server
   refuses agents, agent keys, tokens and card sessions. */

const GRANT_DAYS = [7, 14, 30]

function when(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

function valid(r: unknown): AutonomyResponse | null {
  const v = r as AutonomyResponse | null
  return v && typeof v === 'object' && v.autonomy && typeof v.autonomy.level === 'string' && v.autonomy.plans ? { autonomy: v.autonomy, secrets: v.secrets ?? null } : null
}

export function AutonomySection({
  agent,
  isAdmin,
  version = 0,
  onChanged,
  onOpenTab,
}: {
  agent: ChatAgentInfo
  isAdmin: boolean
  /** Bumped by the other sections when a switch changed there, so the level is re-read. */
  version?: number
  onChanged?: () => void
  onOpenTab?: (tab: string) => void
}) {
  const base = `/agent-chat/agents/${encodeURIComponent(agent.slug)}`
  const [view, setView] = useState<AutonomyView | null>(null)
  const [secrets, setSecrets] = useState<AutonomySecretsInfo | null>(null)
  const [picked, setPicked] = useState<string | null>(null)
  const [pending, setPending] = useState<AutonomyLevel | null>(null)
  const [days, setDays] = useState(GRANT_DAYS[0])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    setError(null)
    api.get<AutonomyResponse>(`${base}/autonomy${picked ? `?workspace=${encodeURIComponent(picked)}` : ''}`)
      .then(r => {
        if (!live) return
        const v = valid(r)
        setView(v?.autonomy ?? null)
        setSecrets(v?.secrets ?? null)
        if (!v) setError('Autonomy could not be loaded.')
      })
      .catch(err => { if (live) setError(err instanceof Error ? err.message : 'Autonomy could not be loaded.') })
    return () => { live = false }
  }, [base, picked, version])

  const id = (k: string) => `bot-autonomy-${k}-${agent.slug}`
  const workspace = view?.workspace ?? null
  const canManage = isAdmin && !!view?.can_manage
  const plan = pending && view ? view.plans[pending] : null

  const apply = async () => {
    if (!pending || !workspace || !plan) return
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      const body: Record<string, unknown> = { workspace, level: pending }
      if (plan.needs_grant_expiry) body.grant_expires_at = new Date(Date.now() + days * 86_400_000).toISOString()
      const r = valid(await api.put<AutonomyResponse>(`${base}/autonomy`, body))
      if (r) {
        setView(r.autonomy)
        setSecrets(r.secrets)
        setNote(`${agent.name} is now on ${AUTONOMY_LEVEL_LABELS[r.autonomy.level]} in ${workspace}. Secret access did not change.`)
      }
      setPending(null)
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The level could not be changed.')
    } finally {
      setBusy(false)
    }
  }

  /* obj 902858: Full Auto for THIS agent here, switched in the drawer through the route Settings, Full Auto
     uses (its own checks and change log). The level is then re-read: it shows as the matching level or Custom. */
  const setFullAuto = async (enabled: boolean) => {
    if (!workspace) return
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      await api.put(`/admin/full-auto/${encodeURIComponent(workspace)}/bots/${encodeURIComponent(agent.slug)}`, { enabled })
      const r = valid(await api.get<AutonomyResponse>(`${base}/autonomy?workspace=${encodeURIComponent(workspace)}`))
      if (r) {
        setView(r.autonomy)
        setSecrets(r.secrets)
        setNote(`Full Auto is now ${enabled ? 'on' : 'off'} for ${agent.name} in ${workspace}. ${r.autonomy.level === 'custom' ? 'The switches now fit no level, so this shows as Custom.' : `The level is ${AUTONOMY_LEVEL_LABELS[r.autonomy.level]}.`} Secret access did not change.`)
      }
      setPending(null)
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Full Auto could not be changed.')
    } finally {
      setBusy(false)
    }
  }

  const setSecretSwitch = async (enabled: boolean) => {
    if (!workspace) return
    setBusy(true)
    setError(null)
    setNote(null)
    try {
      const r = await api.put<{ secrets: AutonomySecretsInfo | null }>(`${base}/secret-access/switch`, { workspace, enabled })
      if (r?.secrets) setSecrets(r.secrets)
      setNote(`Secret access is now ${enabled ? 'on' : 'off'} for ${agent.name} in ${workspace}. The autonomy level did not change.`)
      onChanged?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Secret access could not be changed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-labelledby={id('title')} className="flex flex-col gap-4 border-t border-line pt-4" data-testid="autonomy-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 id={id('title')} className="font-display text-sm font-semibold text-fg-0">Autonomy</h4>
        {view && view.workspaces.length > 1 && (
          <label className="flex items-center gap-2 text-xs text-fg-2">
            Workspace
            <select
              className={cn(INPUT_CLS, 'h-11 w-auto py-0 text-sm sm:h-8 sm:text-xs')}
              data-testid="autonomy-workspace"
              value={workspace ?? ''}
              onChange={e => { setPending(null); setNote(null); setPicked(e.target.value) }}
            >
              {view.workspaces.map(w => <option key={w} value={w}>{w}</option>)}
            </select>
          </label>
        )}
      </div>
      <p className="text-xs leading-relaxed text-fg-2">
        How much {agent.name} does by itself{workspace ? ` in ${workspace}` : ''}. A level is a name for switches that already exist, so
        picking one gives the agent nothing an admin could not already give it switch by switch.
      </p>
      {/* obj 904936: the other two places autonomy is set (admin pages). Links only. */}
      {isAdmin && <AutonomyLinks current="agent" />}
      {error && <Alert tone="alarm">{error}</Alert>}
      {note && <p role="status" className="text-xs text-fg-1" data-testid="autonomy-note">{note}</p>}
      {!view && !error && <p className="text-xs text-fg-2">Loading…</p>}
      {view && !workspace && <p className="text-xs text-fg-2">Give this agent a workspace under Workspace access first.</p>}

      {view && workspace && (
        <>
          <div role="radiogroup" aria-label="Autonomy level" className="flex flex-col gap-2">
            {AUTONOMY_LEVELS.map((level, i) => {
              const current = view.level === level
              const chosen = pending === level
              return (
                <button
                  key={level}
                  type="button"
                  role="radio"
                  aria-checked={current}
                  data-testid={`autonomy-level-${level}`}
                  disabled={!canManage || busy}
                  onClick={() => { setNote(null); setPending(current ? null : level) }}
                  className={cn(
                    'flex min-h-[44px] w-full flex-col gap-1 rounded-md border px-3 py-2.5 text-left outline-none transition-colors duration-fast focus-visible:ring-2 focus-visible:ring-accent/50 disabled:cursor-default',
                    current ? 'border-accent bg-[var(--accent-tint)]' : chosen ? 'border-line-strong bg-surface-2' : 'border-line bg-surface-0 enabled:hover:bg-surface-2',
                  )}
                >
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-fg-2">Level {i + 1}</span>
                    <span className="text-sm font-medium text-fg-0">{AUTONOMY_LEVEL_LABELS[level]}</span>
                    {current && <Badge tone="accent">Current</Badge>}
                    {level === 'ask_first' && !current && <span className="text-xs text-fg-2">Default</span>}
                  </span>
                  <span className="text-xs leading-relaxed text-fg-2">{AUTONOMY_LEVEL_HELP[level]}</span>
                </button>
              )
            })}
          </div>

          {view.level === 'custom' && (
            <Alert tone="info" data-testid="autonomy-custom">
              <span className="font-medium">Custom.</span> {AUTONOMY_LEVEL_HELP.custom}
              <ul className="mt-1.5 flex flex-col gap-0.5">
                {AUTONOMY_SWITCHES.map(s => (
                  <li key={s}>{AUTONOMY_SWITCH_LABELS[s]}: {view.switches[s] ? 'on' : 'off'}</li>
                ))}
                {view.switches.other_approvals && <li>{AUTONOMY_SWITCH_LABELS.other_approvals}: on</li>}
              </ul>
            </Alert>
          )}

          {pending && plan && (
            <div className="flex flex-col gap-2 rounded-md border border-line-strong bg-surface-0 px-3 py-3" data-testid="autonomy-confirm">
              <p className="text-sm font-medium text-fg-0">Change to {AUTONOMY_LEVEL_LABELS[pending]}?</p>
              {plan.blocked ? (
                <Alert tone="amber">{plan.blocked}</Alert>
              ) : (
                <>
                  <p className="text-xs text-fg-2">This changes exactly these switches{workspace ? ` in ${workspace}` : ''}, and nothing else:</p>
                  <ul className="flex list-disc flex-col gap-0.5 pl-5 text-xs text-fg-1">
                    {plan.changes.map(c => (
                      <li key={c.switch}>
                        {AUTONOMY_SWITCH_LABELS[c.switch]}: {c.switch === 'other_approvals' ? 'ended' : c.to ? 'switched on' : c.switch === 'approve_on_my_behalf' ? 'ended' : 'switched off'}
                      </li>
                    ))}
                  </ul>
                  {plan.needs_grant_expiry && (
                    <label className="flex flex-wrap items-center gap-2 text-xs text-fg-2">
                      The merge approval ends after
                      <select
                        className={cn(INPUT_CLS, 'h-11 w-auto py-0 text-sm sm:h-8 sm:text-xs')}
                        data-testid="autonomy-grant-days"
                        value={days}
                        onChange={e => setDays(Number(e.target.value))}
                      >
                        {GRANT_DAYS.filter(d => d <= (view.grant_max_days || 30)).map(d => <option key={d} value={d}>{d} days</option>)}
                      </select>
                      <span>It covers merges only, and every merge still waits for a passed AI review and green checks.</span>
                    </label>
                  )}
                  <p className="text-xs text-fg-2">Secret access and connected accounts do not change.</p>
                </>
              )}
              <div className="flex flex-wrap gap-2">
                {!plan.blocked && (
                  <Button variant="primary" size="sm" className="min-h-[44px] sm:min-h-0" loading={busy} data-testid="autonomy-apply" onClick={() => void apply()}>
                    Change level
                  </Button>
                )}
                <Button variant="ghost" size="sm" className="min-h-[44px] sm:min-h-0" disabled={busy} onClick={() => setPending(null)}>Cancel</Button>
              </div>
            </div>
          )}

          {view.detail.grants.length > 0 && (
            <p className="text-xs text-fg-2" data-testid="autonomy-grants">
              Approvals on your behalf here: {view.detail.grants.map(g => `${g.actions.join(' and ')} until ${when(g.expires_at)}`).join('; ')}.
            </p>
          )}

          <div className="flex flex-col gap-2 rounded-md border border-line bg-surface-0 px-3 py-2.5" data-testid="autonomy-secrets">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Switch
                checked={!!secrets?.switch.enabled}
                disabled={!canManage || !secrets}
                busy={busy}
                label="Secrets"
                data-testid="autonomy-secrets-switch"
                onChange={next => void setSecretSwitch(next)}
              />
              <span className="text-xs text-fg-2">
                {!secrets ? '' : secrets.switch.enabled ? `On. Can use ${secrets.usable_count} of ${secrets.total} workspace secrets by name.` : 'Off. This agent can use no secret here.'}
              </span>
            </div>
            <p className="text-xs leading-relaxed text-fg-2">
              Its own switch. No autonomy level turns it on or off, and Full access does not change it. The agent never sees a value: it names
              a secret and the server adds it to the request. Switching it off keeps the list of secrets you picked, so switching it back on
              restores exactly that list.
            </p>
            {onOpenTab && (
              <div>
                <Button variant="secondary" size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => onOpenTab('secrets')}>Choose which secrets</Button>
              </div>
            )}
          </div>

          <div className="flex flex-col gap-2 rounded-md border border-line bg-surface-0 px-3 py-2.5" data-testid="autonomy-accounts">
            <p className="text-sm font-medium text-fg-0">Connected accounts</p>
            <p className="text-xs leading-relaxed text-fg-2">
              GitHub, Google and other accounts belong to the person who connected them. Each person chooses which agents may use theirs in
              Settings, Connectors, Who can use it. No autonomy level changes that.
            </p>
            {onOpenTab && (
              <div>
                <Button variant="secondary" size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => onOpenTab('reach')}>See what it can reach</Button>
              </div>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <p className="text-xs font-medium text-fg-1">No level ever includes</p>
            <ul className="flex list-disc flex-col gap-0.5 pl-5 text-xs text-fg-2">
              {AUTONOMY_NEVER_INCLUDED.map(line => <li key={line}>{line}</li>)}
            </ul>
          </div>

          {onOpenTab && (
            <div className="flex flex-col gap-2" data-testid="autonomy-fine-tune">
              <p className="text-xs font-medium text-fg-1">Fine tune one switch</p>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => onOpenTab('high-agency')}>Scheduled wakes (High Agency, below)</Button>
                <Button variant="secondary" size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => onOpenTab('full-access')}>Full access</Button>
                <Button variant="secondary" size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => onOpenTab('delegation')}>Approve on my behalf</Button>
              </div>
            </div>
          )}
          <div className="flex flex-col gap-1 rounded-md border border-line bg-surface-0 px-3 py-2" data-testid="autonomy-full-auto">
            <Switch
              checked={view.switches.full_auto}
              disabled={!canManage}
              busy={busy}
              label="Full Auto"
              aria-label={`Full Auto for ${agent.name} in ${workspace}`}
              data-testid="autonomy-full-auto-switch"
              onChange={next => void setFullAuto(next)}
            />
            <p className="text-xs leading-relaxed text-fg-2">
              Stops everyday asks while {agent.name} works in {workspace}: with a merge approval it merges its own passed pull
              requests without asking each time. It gives no new tools or keys, and it never deploys. The switch for every agent in a
              workspace at once is in Settings, Full Auto.
            </p>
          </div>
          {!canManage && <p className="text-xs text-fg-2">Only an admin signed in in the browser can change the level, Full Auto or the Secrets switch.</p>}
        </>
      )}
    </section>
  )
}
