/**
 * Shared allowance for automatic bot actions (obj 904959 / 904961, governance
 * lesson 4), shown on Automations > System right under Queue auto-start, with
 * the other admin limits.
 *
 * Three numbers an admin can change (allowance per goal, allowance per bot, the
 * urgent reserve) and a table of what each bot and each goal has used in the
 * rolling window. `GET|PUT /api/admin/shared-allowance` (admin only on the
 * server). The panel also renders nothing for a non-admin, so the screen and
 * the server agree.
 *
 * The allowance only stops AUTOMATIC bot actions. It never blocks or counts a
 * person, and it never raises a limit set elsewhere.
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { useAuth } from '../../context/AuthContext'
import { Alert, Badge, Button, Card, DataTable, Input, Skeleton, type Column } from '../ui'
import { errText } from '../../lib/format'

export type AllowanceAction = 'followup' | 'stall_restart' | 'time_limit_continue' | 'continuation_card'

export interface SharedAllowanceNumbers {
  per_goal: number
  per_bot: number
  urgent_reserve: number
}

export interface SharedAllowanceState {
  window_hours: number
  limits: SharedAllowanceNumbers
  defaults: SharedAllowanceNumbers
  bots: { bot: string; used: number; limit: number; by_action: Record<AllowanceAction, number> }[]
  goals: {
    loop_id: number
    title: string | null
    owner_bot: string | null
    used: number
    limit: number
    urgent: boolean
    urgent_source: string | null
    by_action: Record<AllowanceAction, number>
  }[]
  urgency_rule: string
}

type FieldKey = keyof SharedAllowanceNumbers

const FIELDS: { key: FieldKey; label: string; min: number; hint: string }[] = [
  { key: 'per_goal', label: 'Allowance per goal', min: 1, hint: 'Automatic actions one goal may use.' },
  { key: 'per_bot', label: 'Allowance per bot', min: 1, hint: 'Automatic actions one bot may use, across all its goals.' },
  { key: 'urgent_reserve', label: 'Urgent reserve per goal', min: 0, hint: 'Extra actions for urgent work after the allowance is used.' },
]
const MAX = 1000

const ACTION_COLUMNS: { key: AllowanceAction; label: string }[] = [
  { key: 'followup', label: 'Follow-ups' },
  { key: 'stall_restart', label: 'Stall restarts' },
  { key: 'time_limit_continue', label: 'Continuations' },
  { key: 'continuation_card', label: 'Cards filed' },
]

function isState(v: unknown): v is SharedAllowanceState {
  const s = v as SharedAllowanceState | null
  return !!s && typeof s === 'object' && !!s.limits && !!s.defaults && Array.isArray(s.bots) && Array.isArray(s.goals)
}

function draftsFrom(s: SharedAllowanceState): Record<FieldKey, string> {
  return { per_goal: String(s.limits.per_goal), per_bot: String(s.limits.per_bot), urgent_reserve: String(s.limits.urgent_reserve) }
}

type BotRow = SharedAllowanceState['bots'][number]
type GoalRow = SharedAllowanceState['goals'][number]

function actionColumns<T extends { by_action: Record<AllowanceAction, number> }>(): Column<T>[] {
  return ACTION_COLUMNS.map(c => ({ key: c.key, header: c.label, align: 'right' as const, cell: (r: T) => r.by_action?.[c.key] ?? 0 }))
}

const botColumns: Column<BotRow>[] = [
  { key: 'bot', header: 'Bot', cell: b => b.bot },
  {
    key: 'used', header: 'Used', align: 'right',
    cell: b => (<>{b.used} of {b.limit}{b.used >= b.limit && <Badge tone="amber" className="ml-2">Used up</Badge>}</>),
  },
  ...actionColumns<BotRow>(),
]

function goalColumnsFor(urgentReserve: number): Column<GoalRow>[] {
  return [
    {
      key: 'goal', header: 'Goal',
      cell: g => (<>L-{g.loop_id}{g.title ? ` ${g.title}` : ''}{g.urgent && <Badge tone="info" className="ml-2">Urgent{g.urgent_source ? `: ${g.urgent_source}` : ''}</Badge>}</>),
    },
    { key: 'owner_bot', header: 'Owner bot', cell: g => g.owner_bot ?? '' },
    {
      key: 'used', header: 'Used', align: 'right',
      cell: g => (<>
        {g.used} of {g.limit}
        {g.urgent && ` (+${urgentReserve} reserve)`}
        {g.used >= g.limit + (g.urgent ? urgentReserve : 0) && <Badge tone="amber" className="ml-2">Used up</Badge>}
      </>),
    },
    ...actionColumns<GoalRow>(),
  ]
}

export function SharedAllowancePanel() {
  const isAdmin = useAuth().user?.role === 'admin'
  const [state, setState] = useState<SharedAllowanceState | null>(null)
  const [drafts, setDrafts] = useState<Record<FieldKey, string> | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)

  const apply = useCallback((s: unknown, reseed: boolean) => {
    if (!isState(s)) return
    setState(s)
    setDrafts(prev => (prev === null || reseed ? draftsFrom(s) : prev))
  }, [])

  const load = useCallback(() => {
    if (!isAdmin) return
    api.get<SharedAllowanceState>('/admin/shared-allowance')
      .then(s => apply(s, false))
      .catch(err => setError(errText(err, 'Could not load the shared allowance.')))
  }, [isAdmin, apply])
  useEffect(load, [load])

  if (!isAdmin) return null

  const parsed = (key: FieldKey, min: number): number | null => {
    const raw = (drafts?.[key] ?? '').trim()
    if (!/^\d+$/.test(raw)) return null
    const n = Number(raw)
    return n >= min && n <= MAX ? n : null
  }
  const changed = FIELDS.filter(f => state && (drafts?.[f.key] ?? '').trim() !== String(state.limits[f.key]))
  const invalid = FIELDS.find(f => parsed(f.key, f.min) === null)
  const atDefaults = !!state && FIELDS.every(f => state.limits[f.key] === state.defaults[f.key])

  const put = async (body: Partial<Record<FieldKey, number | null>>) => {
    setBusy(true)
    setError('')
    setSaved(false)
    try {
      apply(await api.put<SharedAllowanceState>('/admin/shared-allowance', body), true)
      setSaved(true)
    } catch (err) {
      setError(errText(err, 'Saving the shared allowance failed.'))
    } finally {
      setBusy(false)
    }
  }

  const save = () => {
    if (invalid || changed.length === 0) return
    const body: Partial<Record<FieldKey, number>> = {}
    for (const f of changed) body[f.key] = parsed(f.key, f.min) as number
    void put(body)
  }

  const hours = state?.window_hours ?? 24
  const goalColumns = goalColumnsFor(state?.limits.urgent_reserve ?? 0)

  return (
    <Card className="space-y-3" aria-labelledby="shared-allowance-title" data-testid="shared-allowance">
      <div className="space-y-1">
        <h3 id="shared-allowance-title" className="font-display text-lg font-semibold tracking-tight text-fg-0">Shared allowance for automatic bot actions</h3>
        <p className="text-sm text-fg-2">
          Follow-ups a bot sets by itself, stall restarts, automatic continuations and cards a bot files in an automatic
          turn all draw from one allowance per goal and per bot in any rolling {hours} hours. Anything a person types or
          clicks is never counted and never stopped. This sits on top of the other limits and never raises one.
        </p>
      </div>

      {error && <Alert tone="alarm">{error}</Alert>}

      {!state || !drafts ? (
        !error && (
          <div className="space-y-2" aria-hidden="true">
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
          </div>
        )
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3">
            {FIELDS.map(f => (
              <div key={f.key} className="flex flex-col gap-1">
                <label htmlFor={`shared-allowance-${f.key}`} className="text-xs text-fg-3">{f.label}</label>
                <Input
                  id={`shared-allowance-${f.key}`}
                  size="sm"
                  className="w-24"
                  type="number"
                  min={f.min}
                  max={MAX}
                  step={1}
                  inputMode="numeric"
                  value={drafts[f.key]}
                  onChange={e => { setSaved(false); setDrafts({ ...drafts, [f.key]: e.target.value }) }}
                  disabled={busy}
                  title={f.hint}
                />
                <span className="text-xs text-fg-3">Default {state.defaults[f.key]}</span>
              </div>
            ))}
            <div className="flex items-center gap-2 pb-5">
              <Button size="sm" variant="secondary" onClick={save} disabled={busy || changed.length === 0 || !!invalid} loading={busy}>
                Save
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void put({ per_goal: null, per_bot: null, urgent_reserve: null })}
                disabled={busy || atDefaults}
              >
                Reset to defaults
              </Button>
              {saved && <span className="text-xs text-fg-3" role="status">Saved</span>}
            </div>
          </div>
          {invalid && (
            <p className="text-xs text-fg-3" role="alert">
              {invalid.label} must be a whole number from {invalid.min} to {MAX}.
            </p>
          )}

          <div className="space-y-1">
            <h4 className="text-xs font-semibold uppercase tracking-eyebrow text-fg-3">What counts as urgent</h4>
            <p className="text-sm text-fg-2" data-testid="shared-allowance-urgency-rule">{state.urgency_rule}</p>
          </div>

          <div className="space-y-1">
            <h4 className="text-xs font-semibold uppercase tracking-eyebrow text-fg-3">Used by each bot</h4>
            <p className="text-xs text-fg-3">Rolling last {hours} hours.</p>
            {state.bots.length === 0 ? (
              <p className="text-sm text-fg-3">No bot has used any of its allowance in the last {hours} hours.</p>
            ) : (
              <DataTable
                aria-label="Allowance used by each bot"
                columns={botColumns}
                rows={state.bots}
                rowKey={b => b.bot}
                mobileTitle={b => b.bot}
              />
            )}
          </div>

          <div className="space-y-1">
            <h4 className="text-xs font-semibold uppercase tracking-eyebrow text-fg-3">Used by each goal</h4>
            <p className="text-xs text-fg-3">Rolling last {hours} hours.</p>
            {state.goals.length === 0 ? (
              <p className="text-sm text-fg-3">No goal has used any of its allowance in the last {hours} hours.</p>
            ) : (
              <DataTable
                aria-label="Allowance used by each goal"
                columns={goalColumns}
                rows={state.goals}
                rowKey={g => g.loop_id}
                mobileTitle={g => `L-${g.loop_id}${g.title ? ` ${g.title}` : ''}`}
              />
            )}
          </div>
        </>
      )}
    </Card>
  )
}
