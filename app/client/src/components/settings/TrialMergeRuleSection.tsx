/**
 * Settings → Full Auto → Trial merge rule (obj 905106, owner decisions #2230 and
 * #2233). One switch per workspace (operationkit, your-org), off by default.
 * While it is on, a bot may merge the pull request of a card it owns without
 * asking, when the server's checks all hold. Each switch-on is a 14-day trial.
 * `GET /api/admin/trial-merge-rule`, `PUT /api/admin/trial-merge-rule/:workspace`
 * (an admin signed in in the browser).
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Button, Card, Field } from '../ui'
import { Switch } from '../ui/Switch'
import { errText, formatDateTime } from '../../lib/format'

export interface TrialRuleWorkspace {
  workspace: string
  on: boolean
  active: boolean
  expired: boolean
  by: string | null
  why: string | null
  switched_on_at: string | null
  ends_at: string | null
  repos: string[]
}

export interface TrialRuleAuditRow {
  id: number
  ts: string
  workspace: string
  objective_id: number | null
  agent_slug: string | null
  outcome: string | null
  repo: string | null
  pr_number: number | null
}

export interface TrialRuleState {
  trial_days: number
  own_code_repo: string | null
  workspaces: TrialRuleWorkspace[]
  recent: TrialRuleAuditRow[]
}

function isState(v: unknown): v is TrialRuleState {
  const s = v as TrialRuleState | null
  return !!s && Array.isArray(s.workspaces) && s.workspaces.every(w => typeof w.workspace === 'string' && typeof w.on === 'boolean' && Array.isArray(w.repos))
}

/** One line on where the trial stands for a workspace. */
export function trialStatusLine(w: TrialRuleWorkspace): string {
  if (!w.on) return 'Off. Bots ask before every merge, as before.'
  const ends = w.ends_at ? formatDateTime(w.ends_at).label : 'an unknown date'
  if (w.expired) return `Ended ${ends}. Nothing merges under the rule until you switch it on again.`
  return `On until ${ends}${w.by ? `, switched on by ${w.by}` : ''}.`
}

export function TrialMergeRuleSection() {
  const [state, setState] = useState<TrialRuleState | null>(null)
  const [repos, setRepos] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')

  const take = (s: unknown) => {
    if (!isState(s)) return
    setState(s)
    setRepos(Object.fromEntries(s.workspaces.map(w => [w.workspace, w.repos.join('\n')])))
  }
  const load = useCallback(() => {
    api.get<TrialRuleState>('/admin/trial-merge-rule')
      .then(take)
      .catch(err => setError(errText(err, 'Could not load the trial merge rule.')))
  }, [])
  useEffect(load, [load])

  const save = async (workspace: string, kind: string, body: Record<string, unknown>) => {
    setBusy(`${workspace}:${kind}`)
    setError('')
    try {
      take(await api.put<TrialRuleState>(`/admin/trial-merge-rule/${encodeURIComponent(workspace)}`, body))
    } catch (err) {
      setError(errText(err, 'Saving the trial merge rule failed.'))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card className="space-y-3" aria-labelledby="trial-merge-rule-title" data-testid="trial-merge-rule">
      <h3 id="trial-merge-rule-title" className="font-display text-base font-semibold tracking-tight text-fg-0">Trial merge rule</h3>
      <p className="text-sm text-fg-2">
        When this is on for a workspace, a bot merges the pull request of a card it owns without asking you first. The server
        checks every time: the AI review passed the current commit, every check is green on a fresh read, the pull request is
        open and clean, it has no hold, it changes no database, workflow or protected file, and merging it does not deploy.
        If any check fails, nothing is merged and the card says which one.
      </p>
      <p className="text-xs text-fg-3" data-testid="trial-merge-rule-ships-off">
        Off by default. Each switch-on is a {state?.trial_days ?? 14}-day trial, then it stops until you switch it on again.
        It never deploys. Deploys, money, messages to people, secrets, legal and direction stay with you.
      </p>
      {error && <Alert tone="alarm">{error}</Alert>}
      {state?.workspaces.map(w => {
        const text = repos[w.workspace] ?? ''
        const dirty = text.split(/[\s,;]+/).filter(Boolean).join('\n').toLowerCase() !== w.repos.join('\n')
        return (
          <div key={w.workspace} className="space-y-2 rounded-md border border-line-1 p-3" data-testid={`trial-merge-rule-${w.workspace}`}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="flex-1 text-sm font-medium text-fg-0">{w.workspace}</span>
              {w.expired && (
                <Button size="sm" variant="secondary" disabled={busy !== null} loading={busy === `${w.workspace}:renew`}
                  onClick={() => void save(w.workspace, 'renew', { enabled: true })}>
                  Renew for {state.trial_days} days
                </Button>
              )}
              <Switch
                checked={w.on}
                onChange={v => void save(w.workspace, 'switch', { enabled: v })}
                disabled={busy !== null}
                busy={busy === `${w.workspace}:switch`}
                aria-label={`Trial merge rule on for ${w.workspace}`}
              />
            </div>
            <p className="text-xs text-fg-2" data-testid="trial-merge-rule-status">{trialStatusLine(w)}</p>
            <Field
              label="Repos where a merge does not deploy"
              hint={`One owner/name per line. Always covered: this install's own code repo${state.own_code_repo ? ` (${state.own_code_repo})` : ''}. Any repo not listed is left out, and its merges still come to you.`}
            >
              <textarea
                className="min-h-[64px] w-full rounded-md border border-line-1 bg-bg-1 p-2 text-sm text-fg-0"
                value={text}
                onChange={e => setRepos(prev => ({ ...prev, [w.workspace]: e.target.value }))}
                disabled={busy !== null}
                aria-label={`Repos where a merge does not deploy, ${w.workspace}`}
              />
            </Field>
            <Button size="sm" variant="secondary" disabled={!dirty || busy !== null} loading={busy === `${w.workspace}:repos`}
              onClick={() => void save(w.workspace, 'repos', { repos: text })}>
              Save list
            </Button>
          </div>
        )
      })}
      {state && state.recent.length > 0 && (
        <ul className="space-y-1 text-xs text-fg-3" aria-label="Recent merges and refusals under the trial merge rule">
          {state.recent.slice(0, 8).map(r => (
            <li key={r.id}>
              {r.outcome ?? 'checked'} · PR #{r.pr_number ?? '?'}{r.repo ? ` (${r.repo})` : ''}{r.objective_id ? ` · card #${r.objective_id}` : ''}{r.agent_slug ? ` · ${r.agent_slug}` : ''} · <span title={formatDateTime(r.ts).title}>{formatDateTime(r.ts).label}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}
