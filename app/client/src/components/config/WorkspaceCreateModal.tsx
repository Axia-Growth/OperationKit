/**
 * Admin "Add workspace" card & form for the Organizations Settings tab.
 */
import { useState, type FormEvent } from 'react'
import { Plus } from 'lucide-react'
import { Alert, Button, Card, CardHeader, Field, Input } from '../ui'
import { api } from '../../lib/api'

export function WorkspaceCreateModal({ onCreated }: { onCreated: () => Promise<void> }) {
  const [showCreate, setShowCreate] = useState(false)
  const [newName, setNewName] = useState('')
  const [newSlug, setNewSlug] = useState('')
  const [slugDirty, setSlugDirty] = useState(false)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  async function createWorkspace(e: FormEvent) {
    e.preventDefault()
    setCreateError(null)
    const name = newName.trim()
    const slug = newSlug.trim()
    if (!name) { setCreateError('Name is required'); return }
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(slug)) {
      setCreateError('Slug must be 2–41 chars: lowercase letters, numbers and hyphens')
      return
    }
    setCreating(true)
    try {
      await api.post('/admin/workspaces', { slug, name })
      await onCreated()
      setNewName(''); setNewSlug(''); setSlugDirty(false); setShowCreate(false)
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : 'Failed to create workspace')
    } finally {
      setCreating(false)
    }
  }

  return (
    <Card inset>
      <CardHeader
        title="Workspaces"
        actions={
          <Button
            size="sm"
            variant={showCreate ? 'ghost' : 'primary'}
            leftIcon={<Plus className="h-4 w-4" />}
            onClick={() => { setShowCreate(s => !s); setCreateError(null) }}
          >
            {showCreate ? 'Cancel' : 'Add workspace'}
          </Button>
        }
      />
      {showCreate && (
        <form onSubmit={createWorkspace} className="space-y-3 p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Name" id="new-workspace-name">
              <Input
                placeholder="Acme Co"
                value={newName}
                onChange={e => {
                  setNewName(e.target.value)
                  if (!slugDirty) {
                    setNewSlug(e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 41))
                  }
                }}
              />
            </Field>
            <Field label="Slug" id="new-workspace-slug" hint="Lowercase letters, numbers and hyphens">
              <Input
                className="font-mono"
                placeholder="acme"
                value={newSlug}
                onChange={e => { setSlugDirty(true); setNewSlug(e.target.value) }}
              />
            </Field>
          </div>
          {createError && <Alert tone="alarm" title={createError} />}
          <div className="flex justify-end">
            <Button type="submit" variant="primary" size="sm" disabled={creating}>
              {creating ? 'Creating…' : 'Create workspace'}
            </Button>
          </div>
        </form>
      )}
    </Card>
  )
}
