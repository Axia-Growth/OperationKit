/**
 * Admin switch for the High Agency idle-wake skip (L-51 / obj 904788), shown
 * on Automations > System next to Queue auto-start (obj 904851). Off by
 * default: `settings.high_agency_skip_idle_wakes_enabled`.
 * `GET|PUT /api/admin/high-agency-idle-skip` (admin).
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Card } from '../ui'
import { Switch } from '../ui/Switch'
import { errText } from '../../lib/format'

export interface HighAgencyIdleSkipState {
  enabled: boolean
}

export function HighAgencyIdleSkipPanel() {
  const [state, setState] = useState<HighAgencyIdleSkipState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(() => {
    api.get<HighAgencyIdleSkipState>('/admin/high-agency-idle-skip')
      .then(setState)
      .catch(err => setError(errText(err, 'Could not load the idle-wake skip setting.')))
  }, [])
  useEffect(load, [load])

  const toggle = async (enabled: boolean) => {
    setBusy(true)
    setError('')
    try {
      setState(await api.put<HighAgencyIdleSkipState>('/admin/high-agency-idle-skip', { enabled }))
    } catch (err) {
      setError(errText(err, 'Saving the idle-wake skip setting failed.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="space-y-3" aria-labelledby="high-agency-idle-skip-title" data-testid="high-agency-idle-skip">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="high-agency-idle-skip-title" className="flex-1 font-display text-lg font-semibold tracking-tight text-fg-0">
          Skip hourly wakes when nothing has changed
        </h3>
        {state && (
          <Switch
            checked={state.enabled}
            onChange={v => void toggle(v)}
            disabled={busy}
            busy={busy}
            aria-label="Skip hourly wakes when nothing has changed"
          />
        )}
      </div>
      <p className="text-sm text-fg-2">
        A bot's hourly High Agency wake is skipped when nothing it owns has changed since its last wake; one full wake
        still runs every 24 hours. Off by default.
      </p>
      {error && <Alert tone="alarm">{error}</Alert>}
    </Card>
  )
}
