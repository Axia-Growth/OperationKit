/**
 * Admin switch for the weekly lessons review (obj 904921), shown on
 * Automations > System next to Queue auto-start. Off by default:
 * `settings.lessons_review_enabled`. `GET|PUT /api/admin/lessons-review` (admin).
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Card } from '../ui'
import { Switch } from '../ui/Switch'
import { errText } from '../../lib/format'

export interface LessonsReviewState {
  enabled: boolean
}

export function LessonsReviewPanel() {
  const [state, setState] = useState<LessonsReviewState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(() => {
    api.get<LessonsReviewState>('/admin/lessons-review')
      .then(setState)
      .catch(err => setError(errText(err, 'Could not load the weekly lessons review setting.')))
  }, [])
  useEffect(load, [load])

  const toggle = async (enabled: boolean) => {
    setBusy(true)
    setError('')
    try {
      setState(await api.put<LessonsReviewState>('/admin/lessons-review', { enabled }))
    } catch (err) {
      setError(errText(err, 'Saving the weekly lessons review setting failed.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card className="space-y-3" aria-labelledby="lessons-review-switch-title" data-testid="lessons-review-switch">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="lessons-review-switch-title" className="flex-1 font-display text-lg font-semibold tracking-tight text-fg-0">
          Weekly lessons review
        </h3>
        {state && (
          <Switch
            checked={state.enabled}
            onChange={v => void toggle(v)}
            disabled={busy}
            busy={busy}
            aria-label="Weekly lessons review"
          />
        )}
      </div>
      <p className="text-sm text-fg-2">
        Once a week, each workspace's past 7 days are checked for the same mistake made twice or more. Each repeat is
        shown in Needs you as a proposed standing rule to Accept or Dismiss. No rule is saved without your click. Off by
        default.
      </p>
      {error && <Alert tone="alarm">{error}</Alert>}
    </Card>
  )
}
