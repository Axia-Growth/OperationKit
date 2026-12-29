import { useEffect, useMemo, useState } from 'react'
import {
  AGENT_FORM_COLOURS,
  suggestAgentSlug,
  type AgentBuilderOptions,
  type AgentEditPayload,
  type AgentFormColour,
  type AgentFormFields,
  type AgentFormProblem,
  type AgentSaveResult,
} from '@operationkit/shared'
import { api, ApiError } from '../../lib/api'
import { Alert, Button, Checkbox, Field, Input, SkeletonText, Textarea, cn } from '../ui'
import { AgentAvatar } from '../agent-chat/ChatItems'

/* The agent form (L-27 B4, obj 902853): create or edit an agent without
   touching an agent file.

   Fields: name, role, avatar and colour, plain-language instructions, the
   workspaces it may work in, and its memory folders. The server turns them into
   the same agent file the paste path writes, with the same checks
   (POST | PUT /api/agent-builder/agents). Everything the form does not show
   (tools, model, schedules, version and any field a newer release adds) is
   kept as it was; the form lists what it keeps.

   Workspaces are NOT part of the agent file. They are saved through the
   existing admin-only workspace access route, so nothing about who may grant
   a workspace changed. An agent that predates workspace lists keeps its
   "works everywhere" state here: narrowing it is one-way, so that stays on the
   Workspace access tab, where the warning is. */

const COLOUR_LABEL: Record<AgentFormColour, string> = { blue: 'Blue', pink: 'Pink', green: 'Green', amber: 'Amber', grey: 'Grey' }
const COLOUR_SWATCH: Record<AgentFormColour, string> = {
  blue: 'bg-agent-cto',
  pink: 'bg-agent-cmo',
  green: 'bg-agent-coo',
  amber: 'bg-agent-cfo',
  grey: 'bg-agent-general',
}

const EMPTY: AgentFormFields = { name: '', slug: '', description: '', avatar: '', colour: 'blue', instructions: '', knowledge_folders: [] }

interface WorkspaceAccess { mode: 'restricted' | 'unrestricted'; workspaces: string[] }

export interface AgentFormProps {
  mode: 'create' | 'edit'
  /** The agent to edit (edit mode). */
  slug?: string
  onSaved: (result: AgentSaveResult) => void
  onCancel?: () => void
  /** Open the drawer's Workspace access tab (edit mode, for an agent with no workspace list yet). */
  onOpenWorkspaceAccess?: () => void
}

function errorText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback
}

function problemsOf(e: unknown): AgentFormProblem[] {
  if (!(e instanceof ApiError) || !e.body || typeof e.body !== 'object') return []
  const list = (e.body as { problems?: unknown }).problems
  return Array.isArray(list) ? (list.filter(p => p && typeof p === 'object') as AgentFormProblem[]) : []
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n')
}

export function AgentForm({ mode, slug, onSaved, onCancel, onOpenWorkspaceAccess }: AgentFormProps) {
  const editing = mode === 'edit'
  const [form, setForm] = useState<AgentFormFields>(EMPTY)
  const [slugTouched, setSlugTouched] = useState(false)
  const [options, setOptions] = useState<AgentBuilderOptions | null>(null)
  const [loaded, setLoaded] = useState<AgentEditPayload | null>(null)
  const [access, setAccess] = useState<WorkspaceAccess | null>(null)
  const [workspaces, setWorkspaces] = useState<string[]>([])
  const [extraFolder, setExtraFolder] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [problems, setProblems] = useState<AgentFormProblem[]>([])
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    setLoading(true)
    setLoadError(null)
    const jobs: Promise<unknown>[] = [
      api.get<AgentBuilderOptions>('/agent-builder/options').then(o => { if (live) setOptions(o) }),
    ]
    if (editing && slug) {
      jobs.push(
        api.get<AgentEditPayload>(`/agent-builder/agents/${encodeURIComponent(slug)}`).then(p => {
          if (!live) return
          if (!p?.form || !Array.isArray(p.form.knowledge_folders)) throw new Error('This agent could not be opened in the form.')
          setLoaded(p)
          setForm(p.form)
        }),
        api.get<{ access: WorkspaceAccess }>(`/agent-chat/agents/${encodeURIComponent(slug)}/workspaces`).then(r => {
          if (!live || !r?.access) return
          const list = Array.isArray(r.access.workspaces) ? r.access.workspaces : []
          setAccess({ mode: r.access.mode, workspaces: list })
          setWorkspaces(list)
        }),
      )
    }
    Promise.all(jobs)
      .catch(e => { if (live) setLoadError(errorText(e, 'This agent could not be opened in the form.')) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [editing, slug])

  const set = <K extends keyof AgentFormFields>(key: K, value: AgentFormFields[K]) => {
    setNotice(null)
    setForm(cur => {
      const next = { ...cur, [key]: value }
      // The ID follows the name until the person types their own.
      if (!editing && key === 'name' && !slugTouched) next.slug = suggestAgentSlug(String(value))
      return next
    })
  }

  const problemFor = (field: string): string | undefined => problems.find(p => p.field === field)?.message
  const otherProblems = problems.filter(p => !(p.field in EMPTY))

  // Folders the form offers: what the server found, plus any this agent already has.
  const folderChoices = useMemo(() => {
    const all = [...(options?.folders ?? [])]
    for (const f of form.knowledge_folders) if (!all.includes(f)) all.push(f)
    return all
  }, [options, form.knowledge_folders])

  const toggleFolder = (f: string) =>
    set('knowledge_folders', form.knowledge_folders.includes(f) ? form.knowledge_folders.filter(x => x !== f) : [...form.knowledge_folders, f])

  const addFolder = () => {
    const f = extraFolder.trim().replace(/^\/+|\/+$/g, '')
    if (!f) return
    if (!form.knowledge_folders.includes(f)) set('knowledge_folders', [...form.knowledge_folders, f])
    setExtraFolder('')
  }

  const toggleWorkspace = (ws: string) => {
    setNotice(null)
    setWorkspaces(cur => (cur.includes(ws) ? cur.filter(x => x !== ws) : [...cur, ws]))
  }

  // Edit: the list is changed here only for an agent that already has one.
  const workspaceListEditable = !editing || access?.mode === 'restricted'
  const workspacesChanged = editing ? !!access && !sameList(workspaces, access.workspaces) : workspaces.length > 0

  const save = async () => {
    setSaving(true)
    setError(null)
    setProblems([])
    setNotice(null)
    try {
      const result = editing
        ? await api.put<AgentSaveResult>(`/agent-builder/agents/${encodeURIComponent(slug!)}`, form)
        : await api.post<AgentSaveResult>('/agent-builder/agents', form)
      if (workspaceListEditable && workspacesChanged) {
        try {
          await api.put(`/agent-chat/agents/${encodeURIComponent(result.slug)}/workspaces`, { workspaces })
          if (editing) setAccess({ mode: 'restricted', workspaces })
        } catch (e) {
          // The agent itself is saved. Say so, and say what is still open.
          setProblems(result.warnings)
          setError(`The agent was saved, but its workspaces were not: ${errorText(e, 'the change was refused')}. Set them under Workspace access.`)
          if (!editing) onSaved(result)
          return
        }
      }
      setProblems(result.warnings)
      setNotice(editing ? 'Saved.' : 'Agent created.')
      onSaved(result)
    } catch (e) {
      const list = problemsOf(e)
      setProblems(list)
      setError(list.length ? 'Some fields need fixing. Nothing was saved.' : errorText(e, 'The agent could not be saved. Nothing was changed.'))
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <div className="py-4" data-testid="agent-form-loading"><SkeletonText lines={6} /></div>
  if (loadError) return <Alert tone="alarm">{loadError}</Alert>

  const kept = loaded?.kept
  const keptLines: string[] = []
  if (kept) {
    if (kept.tools.length) keptLines.push(`${kept.tools.length} ${kept.tools.length === 1 ? 'tool' : 'tools'}`)
    if (kept.model) keptLines.push(`model ${kept.model}`)
    if (kept.schedules) keptLines.push(`${kept.schedules} ${kept.schedules === 1 ? 'schedule' : 'schedules'}`)
    if (kept.example_prompts) keptLines.push(`${kept.example_prompts} example ${kept.example_prompts === 1 ? 'prompt' : 'prompts'}`)
    if (kept.how_to_use) keptLines.push('its "how to use" text')
    if (kept.version) keptLines.push(`version ${kept.version}`)
    for (const f of kept.other_fields) keptLines.push(`"${f}"`)
  }
  const preview = { name: form.name || 'New agent', avatar: (form.avatar || form.name.slice(0, 1) || 'A').toUpperCase(), colour: form.colour }
  const canSave = !saving && form.name.trim() !== '' && form.instructions.trim() !== '' && (editing || form.slug.trim() !== '')

  return (
    <form
      className="flex flex-col gap-5"
      data-testid="agent-form"
      noValidate
      onSubmit={e => { e.preventDefault(); if (canSave) void save() }}
    >
      {editing && loaded?.source === 'builtin' && (
        <Alert tone="amber">
          This agent ships with the app. Saving makes your own copy of it, so later updates to its built-in instructions will not reach it. Deleting your copy brings the built-in one back.
        </Alert>
      )}

      <div className="flex items-start gap-3">
        <AgentAvatar agent={preview} size="lg" />
        <div className="min-w-0 flex-1">
          <Field label="Name" required error={problemFor('name')}>
            <Input value={form.name} maxLength={80} placeholder="Sales Follow-up" onChange={e => set('name', e.target.value)} />
          </Field>
        </div>
      </div>

      <Field label="Role" hint="One line on what this agent does. People see it when they pick an agent." error={problemFor('description')}>
        <Input value={form.description} maxLength={500} placeholder="Drafts follow-up emails for open deals." onChange={e => set('description', e.target.value)} />
      </Field>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Avatar" hint="One emoji or up to two letters. Leave empty to use the first letter of the name." error={problemFor('avatar')}>
          <Input value={form.avatar} maxLength={4} placeholder="SF" className="sm:max-w-[8rem]" onChange={e => set('avatar', e.target.value)} />
        </Field>
        <fieldset>
          <legend className="text-label text-primary">Colour</legend>
          <div className="mt-1.5 flex flex-wrap gap-2" role="radiogroup" aria-label="Colour">
            {AGENT_FORM_COLOURS.map(c => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={form.colour === c}
                aria-label={COLOUR_LABEL[c]}
                title={COLOUR_LABEL[c]}
                data-testid={`agent-colour-${c}`}
                onClick={() => set('colour', c)}
                className={cn(
                  'grid h-11 w-11 place-items-center rounded-lg border transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
                  form.colour === c ? 'border-accent bg-surface-2' : 'border-line bg-surface-0 hover:border-line-strong',
                )}
              >
                <span aria-hidden="true" className={cn('h-5 w-5 rounded-full', COLOUR_SWATCH[c])} />
              </button>
            ))}
          </div>
          {problemFor('colour') && <p className="mt-1 text-caption text-sig-bad-text">{problemFor('colour')}</p>}
        </fieldset>
      </div>

      <Field
        label="Instructions"
        required
        hint="Write to the agent in plain words: who it is, what it helps with, how it should answer, and what it must never do. Do not put passwords or keys here."
        error={problemFor('instructions')}
      >
        <Textarea
          rows={10}
          value={form.instructions}
          placeholder={'You help our sales team follow up with open deals.\n\nAlways draft, never send. Keep emails under 120 words.'}
          className="font-sans"
          onChange={e => set('instructions', e.target.value)}
        />
      </Field>

      <fieldset data-testid="agent-form-workspaces">
        <legend className="text-label text-primary">Workspaces</legend>
        <p className="mt-0.5 text-caption text-secondary">Where this agent may read, write and be woken. It can work nowhere until it has at least one.</p>
        {workspaceListEditable ? (
          <div className="mt-2 grid gap-1 sm:grid-cols-2">
            {(options?.workspaces ?? []).map(w => (
              <label key={w.slug} className="flex min-h-[44px] items-center gap-2 rounded-md px-2 sm:min-h-[36px]">
                <Checkbox checked={workspaces.includes(w.slug)} onChange={() => toggleWorkspace(w.slug)} aria-label={w.name} />
                <span className="text-sm text-fg-0">{w.name}</span>
              </label>
            ))}
            {(options?.workspaces ?? []).length === 0 && <p className="text-sm text-fg-2">There are no workspaces yet.</p>}
          </div>
        ) : (
          <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface-0 px-3 py-2 text-sm text-fg-1">
            <span>This agent has no workspace list yet, so it can work in every workspace.</span>
            {onOpenWorkspaceAccess && (
              <Button type="button" variant="secondary" size="sm" onClick={onOpenWorkspaceAccess}>Open Workspace access</Button>
            )}
          </div>
        )}
      </fieldset>

      <fieldset data-testid="agent-form-folders">
        <legend className="text-label text-primary">Memory folders</legend>
        <p className="mt-0.5 text-caption text-secondary">The folders in Memory this agent may read and write. Leave all unticked for an agent that needs no notes.</p>
        <div className="mt-2 grid gap-1 sm:grid-cols-2">
          {folderChoices.map(f => (
            <label key={f} className="flex min-h-[44px] items-center gap-2 rounded-md px-2 sm:min-h-[36px]">
              <Checkbox checked={form.knowledge_folders.includes(f)} onChange={() => toggleFolder(f)} aria-label={f} />
              <span className="break-all text-sm text-fg-0">{f}</span>
            </label>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1 sm:max-w-xs">
            <Field label="Another folder" hint="A folder inside Memory, for example clients/acme.">
              <Input
                value={extraFolder}
                placeholder="clients/acme"
                onChange={e => setExtraFolder(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addFolder() } }}
              />
            </Field>
          </div>
          <Button type="button" variant="secondary" size="sm" className="min-h-[44px] sm:min-h-0" disabled={!extraFolder.trim()} onClick={addFolder}>Add folder</Button>
        </div>
        {problemFor('knowledge_folders') && <p className="mt-1 text-caption text-sig-bad-text">{problemFor('knowledge_folders')}</p>}
      </fieldset>

      {!editing && (
        <Field
          label="Agent ID"
          required
          hint="A short name used in its link. Lowercase letters, numbers and hyphens. It cannot be changed later."
          error={problemFor('slug')}
        >
          <Input
            value={form.slug}
            maxLength={41}
            placeholder="sales-follow-up"
            className="font-mono sm:max-w-xs"
            onChange={e => { setSlugTouched(true); set('slug', e.target.value.toLowerCase()) }}
          />
        </Field>
      )}

      {editing && keptLines.length > 0 && (
        <p className="rounded-md bg-surface-2 px-3 py-2 text-xs leading-relaxed text-fg-2" data-testid="agent-form-kept">
          Kept as they are when you save: {keptLines.join(', ')}. Tools and the model are changed under Model and tools.
        </p>
      )}
      {!editing && options && (
        <p className="rounded-md bg-surface-2 px-3 py-2 text-xs leading-relaxed text-fg-2">
          A new agent starts with read-only tools (search and read Memory, read the board). You can give it more under Model and tools after you save.
        </p>
      )}

      {error && <Alert tone="alarm">{error}</Alert>}
      {otherProblems.length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-sm text-sig-bad-text" data-testid="agent-form-problems">
          {otherProblems.map((p, i) => <li key={i}>{p.message}</li>)}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" loading={saving} disabled={!canSave} className="min-h-[44px] sm:min-h-0">
          {editing ? 'Save profile' : 'Create agent'}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" disabled={saving} className="min-h-[44px] sm:min-h-0" onClick={onCancel}>Cancel</Button>
        )}
        {notice && <span role="status" className="text-xs text-fg-2">{notice}</span>}
      </div>
    </form>
  )
}
