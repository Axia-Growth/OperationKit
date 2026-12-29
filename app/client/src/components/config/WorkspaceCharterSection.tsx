/**
 * Workspace charter (obj 904925): three short notes an admin writes per
 * workspace. When filled in, they are added to every bot chat and card worker
 * prompt of this workspace as guidance. The server enforces admin-only editing,
 * the length cap and secret masking; this form only mirrors them.
 */
import { useState, type FormEvent } from 'react'
import { WORKSPACE_CHARTER_FIELD_MAX, type WorkspaceRecord } from '@operationkit/shared'
import { Alert, Button, Field, SettingsSection, Textarea } from '../ui'

export const CHARTER_FIELDS = [
  { key: 'charter_owns', label: 'What this workspace owns' },
  { key: 'charter_never_touches', label: 'What it never touches' },
  { key: 'charter_source_of_truth', label: 'Which source wins when two disagree' },
] as const

export type CharterKey = (typeof CHARTER_FIELDS)[number]['key']
export type CharterDraft = Record<CharterKey, string>

function draftOf(record: WorkspaceRecord): CharterDraft {
  return {
    charter_owns: record.charter_owns ?? '',
    charter_never_touches: record.charter_never_touches ?? '',
    charter_source_of_truth: record.charter_source_of_truth ?? '',
  }
}

export function WorkspaceCharterSection({
  slug,
  record,
  onSave,
}: {
  slug: string
  record: WorkspaceRecord
  /** Saves the three fields; resolves to an error message, or null when saved. */
  onSave: (charter: CharterDraft) => Promise<string | null>
}) {
  const saved = draftOf(record)
  const [draft, setDraft] = useState<CharterDraft>(saved)
  // What the draft was last synced to, so a save (which changes `record`) refreshes the form.
  const [syncedTo, setSyncedTo] = useState(JSON.stringify(saved))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const savedKey = JSON.stringify(saved)
  if (savedKey !== syncedTo) {
    setSyncedTo(savedKey)
    setDraft(saved)
  }
  const dirty = CHARTER_FIELDS.some(f => draft[f.key] !== saved[f.key])
  const tooLong = CHARTER_FIELDS.some(f => draft[f.key].trim().length > WORKSPACE_CHARTER_FIELD_MAX)

  async function submit(e: FormEvent) {
    e.preventDefault()
    setSaving(true)
    setError(null)
    try {
      setError(await onSave(draft))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsSection title="Charter" level={3}>
      <form onSubmit={e => void submit(e)} className="space-y-3" data-testid={`charter-form-${slug}`}>
        <p className="text-xs text-fg-3">
          Every bot and card worker in this workspace reads what you write here. It is guidance only: it never
          overrides your typed instructions or approvals. Leave a field empty to leave it out.
        </p>
        {CHARTER_FIELDS.map(f => {
          const length = draft[f.key].trim().length
          return (
            <Field
              key={f.key}
              label={f.label}
              optional
              action={<span className="text-xs text-fg-3">{length}/{WORKSPACE_CHARTER_FIELD_MAX}</span>}
              error={length > WORKSPACE_CHARTER_FIELD_MAX ? `Keep this under ${WORKSPACE_CHARTER_FIELD_MAX} characters.` : undefined}
            >
              <Textarea
                rows={2}
                name={f.key}
                value={draft[f.key]}
                onChange={e => setDraft(prev => ({ ...prev, [f.key]: e.target.value }))}
                disabled={saving}
              />
            </Field>
          )
        })}
        {error && <Alert tone="alarm" title={error} />}
        <Button type="submit" size="sm" disabled={!dirty || tooLong || saving}>
          {saving ? 'Saving…' : 'Save charter'}
        </Button>
      </form>
    </SettingsSection>
  )
}
