/**
 * Settings → Models → "Reviewer model" (obj 901966, public issue #163).
 *
 * One switch: by default the AI reviewer always runs on the grunt model, same
 * as the worker on an ordinary task/bug card — unchanged review speed and
 * cost. Turned on, when that choice would equal the worker's own model the
 * reviewer instead runs on a different enabled Claude model (the board
 * default first), so the review is a genuine second opinion rather than the
 * same model grading its own work.
 */
import { useEffect, useState } from 'react'
import { api, ApiError } from '../../lib/api'
import { Alert, SettingsSection, Skeleton } from '../ui'
import { Switch } from '../ui/Switch'

interface ReviewerSettingsView {
  prefer_different_model: boolean
}

function errText(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return (err.body as { error?: string } | null)?.error || err.message || fallback
  if (err instanceof Error) return err.message || fallback
  return fallback
}

export function ReviewerModelPanel() {
  const [view, setView] = useState<ReviewerSettingsView | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    api.get<ReviewerSettingsView>('/models/reviewer-settings')
      .then(v => { if (live) setView(v) })
      .catch(err => { if (live) setError(errText(err, 'Could not load the reviewer model setting')) })
    return () => { live = false }
  }, [])

  const toggle = async (next: boolean) => {
    setSaving(true)
    setError('')
    try {
      setView(await api.put<ReviewerSettingsView>('/models/reviewer-settings', { prefer_different_model: next }))
    } catch (err) {
      setError(errText(err, 'Could not save the reviewer model setting'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsSection
      id="reviewer-model"
      title="Reviewer model"
      description="A different model catches more of the blind spots of the model that ran the card, at the cost of slower and more expensive reviews on cards that ran on the cheaper grunt model."
      className="rounded-lg border border-line bg-surface-2 p-4"
      bodyClassName="space-y-3"
    >
      {!view ? (
        error ? null : <Skeleton className="h-11 w-full" aria-hidden="true" />
      ) : (
        <Switch
          checked={view.prefer_different_model}
          onChange={v => void toggle(v)}
          disabled={saving}
          label="Prefer a different model than the one that ran the card for the AI review"
        />
      )}
      {error && <Alert tone="alarm" title={error} />}
    </SettingsSection>
  )
}
