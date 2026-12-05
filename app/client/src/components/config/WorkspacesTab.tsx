/**
 * Organizations (workspaces) Settings tab — extracted from ConfigPage.tsx
 * (behavior frozen).
 */
import { useState, useEffect, useCallback } from 'react'
import {
  Boxes, Plug, Plus, Trash2, ChevronRight, Check, GitBranch, Activity, Unplug, RotateCcw, FolderOpen, TriangleAlert,
} from 'lucide-react'
import {
  Card, CardHeader, Button, Badge, Alert, EmptyState, Skeleton, useConfirm, cn,
  Field, Input, SettingsSection, RowActions,
} from '../ui'
import { useWorkspaces } from '../../hooks/useWorkspaces'
import { useAgents } from '../../hooks/useAgents'
import { useAuth } from '../../context/AuthContext'
import {
  type AgentContext,
  type WorkspacesConfig,
  type WorkspaceConfig,
  type WorkspaceProject,
  type WorkspaceRecord,
  type WorkspaceRepo,
  type WorkspaceIntegration,
  type GithubOrgRepo,
} from '@operationkit/shared'
import { api } from '../../lib/api'
import { Select } from '../ui/Select'

// ── Workspaces Tab ──

// Per-slug shape: canonical name from the DB, project/knowledge/context overlaid
// from the legacy JSON config when present.
interface MergedWorkspace {
  name: string
  description: string
  projects: WorkspaceProject[]
  knowledge: WorkspaceConfig['knowledge'] | undefined
  context: string | null
}

// obj 902160 — what GET /api/admin/workspaces/:slug/knowledge-folder returns.
interface KnowledgeFolderInfo {
  vault_path: string | null
  doc_read_roots: string[]
  doc_write_roots: string[]
  effective_path: string | null
  effective_path_exists: boolean
  effective_path_markdown_count: number | null
  default_path: string
  default_path_exists: boolean
  default_path_markdown_count: number | null
  using_default: boolean
  dual_folders_exist: boolean
  missing_stored_paths: string[]
}

export function WorkspacesTab() {
  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'
  const { workspaces: canonicalWorkspaces, loading: canonicalLoading, refresh: refreshWorkspaces } = useWorkspaces()
  const { slugs: agentSlugs, loading: agentsLoading, labelOf: agentLabelOf } = useAgents()
  const [config, setConfig] = useState<WorkspacesConfig | null>(null)
  const [adminRecords, setAdminRecords] = useState<Record<string, WorkspaceRecord>>({})
  const [repos, setRepos] = useState<Record<string, WorkspaceRepo[]>>({})
  const [loading, setLoading] = useState(true)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [contextContent, setContextContent] = useState<Record<string, string>>({})
  const [poolSaving, setPoolSaving] = useState<string | null>(null)
  const [poolError, setPoolError] = useState<string | null>(null)
  const [kbFolders, setKbFolders] = useState<Record<string, KnowledgeFolderInfo>>({})
  const [kbResetting, setKbResetting] = useState<string | null>(null)

  // Create-workspace form
  const [showCreate, setShowCreate] = useState(false)
  const [newName, setNewName] = useState('')
  const [newSlug, setNewSlug] = useState('')
  const [slugDirty, setSlugDirty] = useState(false)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  // Per-workspace repo form state
  const [repoDraft, setRepoDraft] = useState<Record<string, { name: string; github: string; stack: string }>>({})
  const [repoBusy, setRepoBusy] = useState<string | null>(null)
  const [repoError, setRepoError] = useState<Record<string, string | null>>({})
  const [wsBusy, setWsBusy] = useState<string | null>(null)
  const { confirm, confirmDialog } = useConfirm()

  const loadAdminRecords = useCallback(async () => {
    if (!isAdmin) return
    const records = await api.get<WorkspaceRecord[]>('/admin/workspaces').catch(() => [] as WorkspaceRecord[])
    const byslug: Record<string, WorkspaceRecord> = {}
    for (const r of records || []) byslug[r.slug] = r
    setAdminRecords(byslug)
  }, [isAdmin])

  useEffect(() => {
    const configP = api.get<WorkspacesConfig>('/workspaces-config').catch(() => null)
    Promise.all([configP, loadAdminRecords()])
      .then(([cfg]) => setConfig(cfg))
      .finally(() => setLoading(false))
  }, [loadAdminRecords])

  const loadRepos = useCallback(async (slug: string) => {
    if (!isAdmin) return
    try {
      const list = await api.get<WorkspaceRepo[]>(`/admin/workspaces/${slug}/repos`)
      setRepos(prev => ({ ...prev, [slug]: list }))
    } catch {}
  }, [isAdmin])

  const loadKbFolder = useCallback(async (slug: string) => {
    if (!isAdmin) return
    try {
      const info = await api.get<KnowledgeFolderInfo>(`/admin/workspaces/${slug}/knowledge-folder`)
      // Guard the shape: a stale/mocked client or an unexpected response must
      // not crash the panel on a missing field.
      if (info && Array.isArray(info.missing_stored_paths)) {
        setKbFolders(prev => ({ ...prev, [slug]: info }))
      }
    } catch {}
  }, [isAdmin])

  // obj 902160 — "Reset to default" clears the stored vault_path/doc roots so
  // the workspace falls through to its default knowledge folder, using the
  // existing PATCH route (no new write path).
  async function resetKbFolder(slug: string) {
    setKbResetting(slug)
    try {
      await api.patch(`/admin/workspaces/${slug}`, { vault_path: null, doc_read_roots: [], doc_write_roots: [] })
      await loadKbFolder(slug)
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Failed to reset knowledge folder')
    } finally {
      setKbResetting(null)
    }
  }

  const loadContext = useCallback(async (wsKey: string, contextPath: string) => {
    if (contextContent[wsKey]) return
    try {
      const data = await api.get<{ content: string }>(`/admin/file?path=${encodeURIComponent(contextPath)}`)
      setContextContent(prev => ({ ...prev, [wsKey]: data.content }))
    } catch {}
  }, [contextContent])

  function toggleExpand(key: string, ws: MergedWorkspace) {
    const next = expanded === key ? null : key
    setExpanded(next)
    if (next) {
      if (ws.context) loadContext(key, ws.context)
      if (repos[key] === undefined) loadRepos(key)
      if (kbFolders[key] === undefined) loadKbFolder(key)
    }
  }

  const togglePoolAgent = useCallback(
    async (slug: string, agent: AgentContext) => {
      const current = adminRecords[slug]
      if (!current) return
      const pool = current.default_agent_pool
      const next = pool.includes(agent) ? pool.filter(a => a !== agent) : [...pool, agent]
      setPoolSaving(slug)
      setPoolError(null)
      try {
        const updated = await api.patch<WorkspaceRecord>(`/admin/workspaces/${slug}`, { default_agent_pool: next })
        setAdminRecords(prev => ({ ...prev, [slug]: updated }))
      } catch (e) {
        setPoolError(e instanceof Error ? e.message : 'Pool update failed')
      } finally {
        setPoolSaving(null)
      }
    },
    [adminRecords],
  )

  async function createWorkspace(e: React.FormEvent) {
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
      await Promise.all([refreshWorkspaces(), loadAdminRecords()])
      setNewName(''); setNewSlug(''); setSlugDirty(false); setShowCreate(false)
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : 'Failed to create workspace')
    } finally {
      setCreating(false)
    }
  }

  /**
   * Un-archive an organization — obj 900197.
   *
   * Archiving is a soft delete (`DELETE /api/admin/workspaces/:slug` sets
   * `archived = 1`), and `GET /api/workspaces` filters archived rows out. This
   * page used to render ONLY that filtered list, so an archived org vanished
   * from the product with no way back: example and operationkit had to be
   * un-archived straight in SQLite plus a restart. The admin list
   * (`/admin/workspaces`) has always included archived rows and PATCH has
   * always accepted `archived: false` — the gap was purely this UI.
   */
  async function restoreWorkspace(slug: string) {
    setWsBusy(slug)
    try {
      await api.patch(`/admin/workspaces/${slug}`, { archived: false })
      await Promise.all([refreshWorkspaces(), loadAdminRecords()])
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Failed to restore workspace')
    } finally {
      setWsBusy(null)
    }
  }

  /**
   * Delete an ARCHIVED workspace so it leaves this list — obj 900870.
   *
   * A soft-delete: the server only stamps `deleted_at`. No card, secret
   * (workspace or Shared), repo, connection or member is removed, and an
   * active workspace is refused (409). The confirm copy says exactly that,
   * and how to get it back.
   */
  async function deleteArchivedWorkspace(slug: string, name: string) {
    if (!(await confirm({
      title: 'Delete archived workspace?',
      message: (
        <>
          <span className="block">
            “{name}” will be removed from the archived list. Nothing is permanently deleted: its cards,
            secrets, repos and members are kept, and no other workspace or Shared secret is touched.
          </span>
          <span className="mt-2 block">
            To recover it later, an admin can call <code className="font-mono text-xs">POST /api/admin/workspaces/{slug}/undelete</code> and it returns to this list.
          </span>
        </>
      ),
      confirmLabel: 'Delete workspace',
      danger: true,
    }))) return
    setWsBusy(slug)
    try {
      await api.post(`/admin/workspaces/${slug}/delete`, { confirm: slug })
      await Promise.all([refreshWorkspaces(), loadAdminRecords()])
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Failed to delete workspace')
    } finally {
      setWsBusy(null)
    }
  }

  async function removeWorkspace(slug: string, name: string) {
    if (!(await confirm({
      title: 'Remove workspace?',
      message: `“${name}” will be archived and hidden from the board.`,
      confirmLabel: 'Remove',
      danger: true,
    }))) return
    setWsBusy(slug)
    try {
      await api.del(`/admin/workspaces/${slug}`)
      await Promise.all([refreshWorkspaces(), loadAdminRecords()])
      if (expanded === slug) setExpanded(null)
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Failed to remove workspace')
    } finally {
      setWsBusy(null)
    }
  }

  async function addRepo(slug: string, e: React.FormEvent) {
    e.preventDefault()
    const draft = repoDraft[slug] || { name: '', github: '', stack: '' }
    const name = draft.name.trim()
    if (!name) { setRepoError(prev => ({ ...prev, [slug]: 'Repo name is required' })); return }
    setRepoBusy(slug)
    setRepoError(prev => ({ ...prev, [slug]: null }))
    try {
      const stack = draft.stack.split(',').map(s => s.trim()).filter(Boolean)
      const created = await api.post<WorkspaceRepo>(`/admin/workspaces/${slug}/repos`, {
        name,
        github: draft.github.trim() || null,
        stack,
      })
      setRepos(prev => ({ ...prev, [slug]: [...(prev[slug] || []), created] }))
      setRepoDraft(prev => ({ ...prev, [slug]: { name: '', github: '', stack: '' } }))
    } catch (e) {
      setRepoError(prev => ({ ...prev, [slug]: e instanceof Error ? e.message : 'Failed to add repo' }))
    } finally {
      setRepoBusy(null)
    }
  }

  async function toggleDocs(slug: string, repo: WorkspaceRepo) {
    try {
      const updated = await api.patch<WorkspaceRepo>(`/admin/workspaces/${slug}/repos/${repo.id}`, {
        docs_enabled: !repo.docs_enabled,
      })
      setRepos(prev => ({
        ...prev,
        [slug]: (prev[slug] || []).map(r => (r.id === repo.id ? { ...updated, code_health: r.code_health } : r)),
      }))
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Failed to update living docs')
    }
  }

  // obj 901770 — the repo's recurring code-health Job. Off by default; switching
  // it on is this admin's click (the server refuses an API key or bearer token).
  async function setCodeHealth(slug: string, repo: WorkspaceRepo, next: { enabled: boolean; cadence?: 'weekly' | 'daily' }) {
    if (next.enabled && !repo.code_health?.enabled) {
      const limits = repo.code_health?.limits
      if (!(await confirm({
        title: 'Turn on code health?',
        message:
          `${next.cadence === 'daily' ? 'Every day' : 'Every Monday'} an agent looks at ${repo.github ?? repo.name} and opens at most one small pull request ` +
          `that cleans up one piece of tech debt (or reports that nothing needed doing). An independent AI review checks every pull request. ` +
          `A small one (up to ${limits?.maxFiles ?? 8} files and ${limits?.maxLines ?? 200} lines, no database, dependency or CI changes) ` +
          `merges itself only when green auto-merge is on; anything bigger waits in Needs You. Nothing is deployed.`,
        confirmLabel: 'Turn on',
      }))) return
    }
    try {
      const status = await api.put<NonNullable<WorkspaceRepo['code_health']>>(
        `/admin/workspaces/${slug}/repos/${repo.id}/code-health`,
        next,
      )
      setRepos(prev => ({
        ...prev,
        [slug]: (prev[slug] || []).map(r => (r.id === repo.id ? { ...r, code_health: status } : r)),
      }))
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Failed to update code health')
    }
  }

  async function removeRepo(slug: string, repo: WorkspaceRepo) {
    if (!(await confirm({
      title: 'Remove repo?',
      message: `“${repo.name}” will be removed from this workspace.`,
      confirmLabel: 'Remove',
      danger: true,
    }))) return
    try {
      await api.del(`/admin/workspaces/${slug}/repos/${repo.id}`)
      setRepos(prev => ({ ...prev, [slug]: (prev[slug] || []).filter(r => r.id !== repo.id) }))
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Failed to remove repo')
    }
  }

  if (loading || canonicalLoading) {
    return (
      <div className="space-y-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <Card key={i} inset>
            <div className="flex items-center justify-between p-4">
              <div className="space-y-2">
                <Skeleton className="h-4 w-36" />
                <Skeleton className="h-3 w-52" />
              </div>
              <Skeleton className="h-7 w-7 rounded-md" />
            </div>
          </Card>
        ))}
      </div>
    )
  }

  const metaBySlug = config?.workspaces ?? {}
  // Archived orgs are invisible to /api/workspaces, so they come from the
  // admin list — which is the only place they can be seen or restored.
  const archivedWorkspaces = Object.values(adminRecords)
    .filter(r => r.archived)
    .sort((a, b) => a.sort_order - b.sort_order || a.slug.localeCompare(b.slug))
  const archivedSlugs = new Set(archivedWorkspaces.map(r => r.slug))

  // Active first, archived at the bottom (obj 900683): never let an archived
  // org leak into the active group even if a stale roster still carries it.
  const workspaces: Array<[string, MergedWorkspace]> = canonicalWorkspaces.filter(w => !archivedSlugs.has(w.slug)).map(w => {
    const meta = metaBySlug[w.slug]
    return [w.slug, {
      name: meta?.name ?? w.name,
      description: meta?.description ?? '',
      // A project written by repo registration (services/workspaces-json.ts)
      // is just { name, path } — no stack. Normalise so one such entry can't
      // crash the whole Settings page on `.map` of undefined (obj 901654).
      projects: (Array.isArray(meta?.projects) ? meta.projects : [])
        .filter((p): p is WorkspaceProject => !!p && typeof p === 'object' && typeof p.name === 'string')
        .map(p => ({ ...p, stack: Array.isArray(p.stack) ? p.stack : [] })),
      knowledge: meta?.knowledge,
      context: meta?.context ?? null,
    }]
  })

  function draftFor(slug: string) {
    return repoDraft[slug] || { name: '', github: '', stack: '' }
  }
  function setDraft(slug: string, patch: Partial<{ name: string; github: string; stack: string }>) {
    setRepoDraft(prev => ({ ...prev, [slug]: { ...draftFor(slug), ...patch } }))
  }

  return (
    <div className="space-y-4">
      {confirmDialog}
      {/* Create workspace (admin) */}
      {isAdmin && (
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
      )}

      {workspaces.length === 0 && (
        <Card>
          <EmptyState
            icon={<Boxes className="h-5 w-5" />}
            title="No workspaces"
            description="A workspace is a boundary — its own board, secrets and users. Create one when a project or team needs to be kept separate from the rest."
          />
        </Card>
      )}

      {/* Active organizations — always listed before the archived group
          (obj 900683). The label only shows when there is an archived group to
          contrast with, so a board with no archived orgs looks unchanged. */}
      <div data-testid="active-organizations" className="space-y-4">
      {isAdmin && archivedWorkspaces.length > 0 && workspaces.length > 0 && (
        <div className="px-1 text-xs font-medium uppercase tracking-eyebrow text-fg-3">
          Active workspaces ({workspaces.length})
        </div>
      )}
      {workspaces.map(([key, ws]) => {
        const dbRepos = repos[key] || []
        const isOpen = expanded === key
        return (
          <Card key={key} inset>
            {/* Header row */}
            <div className="flex items-center gap-2 px-4 py-3">
              <button type="button" onClick={() => toggleExpand(key, ws)} aria-expanded={isOpen} className="flex min-h-8 min-w-0 flex-1 items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-accent/50">
                <ChevronRight className={cn('h-4 w-4 shrink-0 text-fg-3 transition-transform', isOpen && 'rotate-90')} />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-display text-base font-semibold text-fg-0">{ws.name}</h3>
                    <span className="font-mono text-xs text-fg-3">{key}</span>
                    <Badge tone="neutral">{ws.projects.length + dbRepos.length} {ws.projects.length + dbRepos.length === 1 ? 'repo' : 'repos'}</Badge>
                  </div>
                  {ws.description && <p className="mt-0.5 truncate text-xs text-fg-3">{ws.description}</p>}
                </div>
              </button>
              {isAdmin && (
                <RowActions
                  label={`Actions for ${ws.name}`}
                  actions={[{
                    label: 'Remove workspace',
                    icon: <Trash2 className="h-3.5 w-3.5" />,
                    danger: true,
                    disabled: wsBusy === key,
                    onSelect: () => void removeWorkspace(key, ws.name),
                  }]}
                />
              )}
            </div>

            {isOpen && (
              <div className="space-y-4 border-t border-line p-4">
                {/* Knowledge folder (admin) — obj 902160 */}
                {isAdmin && (
                  <SettingsSection title="Knowledge folder" level={3}>
                    {!kbFolders[key] && <Skeleton className="h-10 w-full" />}
                    {kbFolders[key] && (() => {
                      const info = kbFolders[key]
                      // Always show the stored path(s), not only when one is missing —
                      // obj 902160 follow-up: a stored path that exists on disk is still
                      // worth seeing next to the effective path, especially once it
                      // differs from the default folder.
                      const storedPaths = [...new Set([
                        ...(info.vault_path ? [info.vault_path] : []),
                        ...info.doc_read_roots,
                        ...info.doc_write_roots,
                      ])]
                      const resetButton = (
                        <Button
                          size="sm"
                          variant="secondary"
                          leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
                          disabled={kbResetting === key}
                          onClick={() => void resetKbFolder(key)}
                        >
                          {kbResetting === key ? 'Resetting…' : 'Reset to default'}
                        </Button>
                      )
                      return (
                        <div className="space-y-2">
                          <div className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface-1 px-3 py-2">
                            <FolderOpen className="h-4 w-4 shrink-0 text-fg-3" />
                            <span className="truncate font-mono text-xs text-fg-1">{info.effective_path ?? '(none)'}</span>
                            {info.using_default && <Badge tone="neutral">default</Badge>}
                            {!info.effective_path_exists && (
                              <Badge tone="alarm">missing on this server</Badge>
                            )}
                          </div>
                          {storedPaths.length > 0 && (
                            <div className="rounded-md border border-line bg-surface-1 px-3 py-2 text-xs text-fg-2">
                              <div className="font-medium text-fg-1">Stored path{storedPaths.length > 1 ? 's' : ''}</div>
                              <ul className="mt-1 list-inside list-disc space-y-0.5 font-mono">
                                {storedPaths.map(p => <li key={p}>{p}</li>)}
                              </ul>
                            </div>
                          )}
                          {info.missing_stored_paths.length > 0 && (
                            <Alert
                              tone="alarm"
                              title={
                                <span className="inline-flex items-center gap-1.5">
                                  <TriangleAlert className="h-3.5 w-3.5" />
                                  A stored folder for this workspace does not exist on this server
                                </span>
                              }
                            >
                              <div className="space-y-2 text-xs">
                                <ul className="list-inside list-disc space-y-0.5 font-mono">
                                  {info.missing_stored_paths.map(p => <li key={p}>{p}</li>)}
                                </ul>
                                <p>
                                  Card sessions and members fall back to the default folder above when it exists.
                                  Reset clears the stored path(s) so this workspace always uses the default.
                                </p>
                                {resetButton}
                              </div>
                            </Alert>
                          )}
                          {info.dual_folders_exist && (
                            <Alert
                              tone="alarm"
                              title={
                                <span className="inline-flex items-center gap-1.5">
                                  <TriangleAlert className="h-3.5 w-3.5" />
                                  Two knowledge folders exist for this workspace
                                </span>
                              }
                            >
                              <div className="space-y-2 text-xs">
                                <p>
                                  The stored folder and the default folder both exist on this server and are
                                  different — notes may be split between them. Resetting does not move or
                                  delete any files; move the ones you want to keep into the default folder
                                  first.
                                </p>
                                <ul className="list-inside list-disc space-y-0.5 font-mono">
                                  <li>
                                    {info.effective_path} — {info.effective_path_markdown_count ?? '?'} markdown file(s) (in use now)
                                  </li>
                                  <li>
                                    {info.default_path} — {info.default_path_markdown_count ?? '?'} markdown file(s) (default)
                                  </li>
                                </ul>
                                {resetButton}
                              </div>
                            </Alert>
                          )}
                          {!info.using_default && info.missing_stored_paths.length === 0 && !info.dual_folders_exist && (
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface-1 px-3 py-2 text-xs text-fg-2">
                              <span>This workspace uses a custom folder instead of the default one above.</span>
                              {resetButton}
                            </div>
                          )}
                        </div>
                      )
                    })()}
                  </SettingsSection>
                )}

                {/* Knowledge */}
                {ws.knowledge && (
                  <SettingsSection title="Knowledge" level={3}>
                    <div className="flex flex-wrap gap-2">
                      <Badge tone="neutral" mono>qmd: {ws.knowledge.qmd_collection}</Badge>
                      {ws.knowledge.qmd_filter && <Badge tone="neutral" mono>{ws.knowledge.qmd_filter}</Badge>}
                    </div>
                  </SettingsSection>
                )}

                {/* Agent pool (admin) */}
                {isAdmin && adminRecords[key] && (
                  <SettingsSection
                    title="Agent pool"
                    level={3}
                    actions={poolSaving === key ? <span className="text-xs text-fg-3">saving…</span> : undefined}
                  >
                    <div className="flex flex-wrap gap-1.5">
                      {agentsLoading && <Skeleton className="h-7 w-56" />}
                      {agentSlugs.map(a => {
                        const on = adminRecords[key].default_agent_pool.includes(a)
                        return (
                          <button
                            key={a}
                            type="button"
                            aria-pressed={on}
                            onClick={() => togglePoolAgent(key, a)}
                            disabled={poolSaving === key}
                            className={cn(
                              'rounded-md border px-2 py-1 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent/50 disabled:opacity-50',
                              on
                                ? 'border-[color:var(--accent-line)] bg-surface-2 text-accent'
                                : 'border-line bg-surface-1 text-fg-3 hover:text-fg-1',
                            )}
                          >
                            {agentLabelOf(a)}
                          </button>
                        )
                      })}
                    </div>
                    <p className="mt-1.5 text-xs text-fg-3">
                      {adminRecords[key].default_agent_pool.length === 0
                        ? 'Empty pool — every bot is allowed (the default).'
                        : 'Only bots above can be assigned to cards in this workspace.'}
                    </p>
                    {poolError && poolSaving !== key && <Alert tone="alarm" title={poolError} className="mt-2" />}
                  </SettingsSection>
                )}

                {/* Repos */}
                <SettingsSection title="Repos & projects" level={3}>
                  <div className="space-y-2">
                    {/* DB-backed (removable) */}
                    {dbRepos.map(repo => (
                      <div key={`db-${repo.id}`} className="flex items-center justify-between gap-3 rounded-md border border-line bg-surface-1 px-3 py-2.5">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-medium text-fg-0">{repo.name}</span>
                            {repo.github && (
                              <a href={`https://github.com/${repo.github}`} target="_blank" rel="noopener noreferrer"
                                 className="font-mono text-xs text-status-working hover:underline">{repo.github}</a>
                            )}
                            {(repo.stack ?? []).map(s => <Badge key={s} tone="neutral">{s}</Badge>)}
                            {repo.docs_enabled && <Badge tone="verify">living docs</Badge>}
                            {repo.code_health?.enabled && (
                              <Badge tone={repo.code_health.paused ? 'neutral' : 'verify'}>
                                {`code health · ${repo.code_health.cadence}${repo.code_health.paused ? ' · paused' : ''}`}
                              </Badge>
                            )}
                          </div>
                          {repo.description && <p className="mt-0.5 text-xs text-fg-3">{repo.description}</p>}
                          {repo.repo_path && (
                            <p className="mt-0.5 font-mono text-xs text-fg-3">{repo.repo_path} · {repo.docs_path || 'docs/product'}</p>
                          )}
                        </div>
                        {isAdmin && (
                          <RowActions
                            label={`Actions for ${repo.name}`}
                            actions={[
                              { label: repo.docs_enabled ? 'Pause docs' : 'Live docs', onSelect: () => void toggleDocs(key, repo) },
                              ...(repo.code_health?.enabled
                                ? [
                                    repo.code_health.cadence === 'weekly'
                                      ? { label: 'Code health daily', onSelect: () => void setCodeHealth(key, repo, { enabled: true, cadence: 'daily' }) }
                                      : { label: 'Code health weekly', onSelect: () => void setCodeHealth(key, repo, { enabled: true, cadence: 'weekly' }) },
                                    { label: 'Stop code health', onSelect: () => void setCodeHealth(key, repo, { enabled: false }) },
                                  ]
                                : [{
                                    label: 'Code health weekly',
                                    disabled: !!repo.code_health?.unavailable,
                                    onSelect: () => void setCodeHealth(key, repo, { enabled: true, cadence: 'weekly' }),
                                  }]),
                              { label: 'Remove repo', icon: <Trash2 className="h-3.5 w-3.5" />, danger: true, onSelect: () => void removeRepo(key, repo) },
                            ]}
                          />
                        )}
                      </div>
                    ))}
                    {/* Legacy JSON projects (read-only) */}
                    {ws.projects.map(proj => (
                      <div key={`cfg-${proj.name}`} className="flex items-center justify-between gap-3 rounded-md border border-line-soft bg-surface-1 px-3 py-2.5">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-medium text-fg-1">{proj.name}</span>
                            {proj.github && (
                              <a href={`https://github.com/${proj.github}`} target="_blank" rel="noopener noreferrer"
                                 className="font-mono text-xs text-status-working hover:underline">{proj.github}</a>
                            )}
                            {proj.stack.map(s => <Badge key={s} tone="neutral">{s}</Badge>)}
                          </div>
                          {proj.description && <p className="mt-0.5 text-xs text-fg-3">{proj.description}</p>}
                        </div>
                        <Badge tone="neutral">config</Badge>
                      </div>
                    ))}
                    {dbRepos.length === 0 && ws.projects.length === 0 && (
                      <p className="text-xs text-fg-3">No repos yet.</p>
                    )}
                  </div>

                  {/* Add repo (admin) */}
                  {isAdmin && (
                    <form onSubmit={e => addRepo(key, e)} className="mt-3 grid grid-cols-1 gap-3 rounded-md border border-line bg-surface-1 p-3 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end">
                      <Field label="Repo name" id={`repo-name-${key}`}>
                        <Input placeholder="my-app" value={draftFor(key).name}
                               onChange={e => setDraft(key, { name: e.target.value })} />
                      </Field>
                      <Field label="GitHub repo" id={`repo-github-${key}`} optional>
                        <Input className="font-mono" placeholder="owner/repo" value={draftFor(key).github}
                               onChange={e => setDraft(key, { github: e.target.value })} />
                      </Field>
                      <Field label="Stack, comma-separated" id={`repo-stack-${key}`} optional>
                        <Input placeholder="react, supabase" value={draftFor(key).stack}
                               onChange={e => setDraft(key, { stack: e.target.value })} />
                      </Field>
                      <Button type="submit" variant="secondary" disabled={repoBusy === key}
                              leftIcon={<Plus className="h-4 w-4" />} className="shrink-0">
                        {repoBusy === key ? 'Adding…' : 'Add repo'}
                      </Button>
                    </form>
                  )}
                  {repoError[key] && <Alert tone="alarm" title={repoError[key]} className="mt-2" />}
                </SettingsSection>

                {/* Connections (admin) — GitHub org + PostHog per workspace */}
                {isAdmin && (
                  <ConnectionsSection slug={key} onRepoAdded={() => loadRepos(key)} />
                )}

                {/* Context preview */}
                {contextContent[key] && (
                  <SettingsSection title="Context file" level={3}>
                    <pre className="max-h-64 overflow-auto rounded-md border border-line bg-surface-1 p-3 font-mono text-xs leading-relaxed text-fg-2 whitespace-pre-wrap">
                      {contextContent[key]}
                    </pre>
                  </SettingsSection>
                )}
              </div>
            )}
          </Card>
        )
      })}
      </div>

      {/* Archived organizations (admin) — obj 900197. Without this an archived
          org is unreachable from the UI entirely. Rendered LAST (obj 900683):
          active orgs lead and archived ones sit at the bottom as their own group. */}
      {isAdmin && archivedWorkspaces.length > 0 && (
        <Card inset data-testid="archived-organizations">
          <CardHeader title={`Archived workspaces (${archivedWorkspaces.length})`} eyebrow="Hidden from the board" />
          <div className="divide-y divide-line">
            {archivedWorkspaces.map(r => (
              <div key={r.slug} className="flex items-center gap-2 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-display text-base font-semibold text-fg-2">{r.name || r.slug}</h3>
                    <span className="font-mono text-xs text-fg-3">{r.slug}</span>
                    <Badge tone="neutral">archived</Badge>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
                  disabled={wsBusy === r.slug}
                  onClick={() => restoreWorkspace(r.slug)}
                >
                  {wsBusy === r.slug ? 'Restoring…' : 'Restore'}
                </Button>
                {/* obj 900870: Delete lives ONLY on archived rows — an active
                    workspace has no delete shortcut. Shared danger + confirm
                    patterns (Button variant=danger, useConfirm). */}
                <Button
                  size="sm"
                  variant="danger"
                  leftIcon={<Trash2 className="h-3.5 w-3.5" />}
                  disabled={wsBusy === r.slug}
                  data-testid={`delete-archived-${r.slug}`}
                  onClick={() => deleteArchivedWorkspace(r.slug, r.name || r.slug)}
                >
                  Delete
                </Button>
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  )
}
// ── Connections (GitHub org + PostHog, per workspace) ──

const POSTHOG_HOSTS = [
  { value: 'https://us.i.posthog.com', label: 'US Cloud' },
  { value: 'https://eu.i.posthog.com', label: 'EU Cloud' },
  { value: '__self', label: 'Self-hosted' },
] as const

function ConnectionPanel({
  icon, title, connected, actions, children,
}: { icon: React.ReactNode; title: string; connected: boolean; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="rounded-md border border-line bg-surface-1 p-3.5">
      <div className="mb-3 flex items-center gap-2">
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md border border-line bg-surface-2 text-fg-2">
          {icon}
        </span>
        <span className="text-sm font-semibold text-fg-0">{title}</span>
        {connected
          ? <Badge tone="verify" className="ml-auto"><Check className="mr-1 inline h-3 w-3" />Connected</Badge>
          : <Badge tone="neutral" className="ml-auto">Not connected</Badge>}
        {actions}
      </div>
      {children}
    </div>
  )
}

function GithubConnect({ slug, integration, onChange, onRepoAdded }: {
  slug: string
  integration: WorkspaceIntegration | undefined
  onChange: () => void
  onRepoAdded: () => void
}) {
  const connected = integration?.status === 'connected'
  const [org, setOrg] = useState('')
  const [tokenVal, setTokenVal] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Org repo picker
  const [showPicker, setShowPicker] = useState(false)
  const [orgRepos, setOrgRepos] = useState<GithubOrgRepo[] | null>(null)
  const [picking, setPicking] = useState<string | null>(null)
  const [pickerError, setPickerError] = useState<string | null>(null)
  const { confirm, confirmDialog } = useConfirm()

  async function connect(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    if (!org.trim() || !tokenVal.trim()) { setError('Org and token are required'); return }
    setBusy(true)
    try {
      await api.post(`/admin/workspaces/${slug}/integrations/github`, { org: org.trim(), token: tokenVal.trim() })
      setOrg(''); setTokenVal(''); onChange()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Connection failed')
    } finally { setBusy(false) }
  }

  async function disconnect() {
    if (!(await confirm({
      title: 'Disconnect GitHub?',
      message: 'GitHub will be disconnected from this workspace.',
      confirmLabel: 'Disconnect',
      danger: true,
    }))) return
    try { await api.del(`/admin/workspaces/${slug}/integrations/github`); onChange() }
    catch (e) { alert(e instanceof Error ? e.message : 'Disconnect failed') }
  }

  async function openPicker() {
    setShowPicker(s => !s)
    if (orgRepos === null) {
      setPickerError(null)
      try { setOrgRepos(await api.get<GithubOrgRepo[]>(`/admin/workspaces/${slug}/integrations/github/repos`)) }
      catch (e) { setPickerError(e instanceof Error ? e.message : 'Failed to load repos'); setOrgRepos([]) }
    }
  }

  async function pickRepo(repo: GithubOrgRepo) {
    setPicking(repo.full_name)
    try {
      await api.post(`/admin/workspaces/${slug}/repos`, {
        name: repo.name,
        github: repo.full_name,
        stack: repo.language ? [repo.language] : [],
      })
      onRepoAdded()
    } catch (e) {
      setPickerError(e instanceof Error ? e.message : 'Failed to add repo')
    } finally { setPicking(null) }
  }

  return (
    <ConnectionPanel
      icon={<GitBranch className="h-4 w-4" />}
      title="GitHub"
      connected={connected}
      actions={connected ? (
        <RowActions
          label="GitHub connection actions"
          actions={[{ label: 'Disconnect GitHub', icon: <Unplug className="h-3.5 w-3.5" />, danger: true, onSelect: () => void disconnect() }]}
        />
      ) : undefined}
    >
      {confirmDialog}
      {connected ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge mono>{integration?.org}</Badge>
            {integration?.token_last4 && <Badge tone="neutral" mono>token {integration.token_last4}</Badge>}
            {typeof integration?.repo_count === 'number' && (
              <span className="text-fg-3">{integration.repo_count} {integration.repo_count === 1 ? 'repo' : 'repos'}</span>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="md" variant="secondary" leftIcon={<Plus className="h-4 w-4" />} onClick={openPicker}>
              {showPicker ? 'Hide org repos' : 'Add repo from org'}
            </Button>
          </div>
          {showPicker && (
            <div className="rounded-md border border-line bg-surface-2 p-2">
              {orgRepos === null && (
                <div className="space-y-1.5 px-1 py-2">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <Skeleton key={i} className="h-7 w-full rounded-md" />
                  ))}
                </div>
              )}
              {orgRepos && orgRepos.length === 0 && !pickerError && (
                <p className="px-1 py-2 text-xs text-fg-3">No repos found in this org.</p>
              )}
              <div className="max-h-56 space-y-1 overflow-y-auto">
                {orgRepos?.map(r => (
                  <div key={r.full_name} className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-surface-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-fg-1">{r.name}</span>
                        {r.private && <Badge tone="amber">private</Badge>}
                        {r.language && <Badge tone="neutral">{r.language}</Badge>}
                      </div>
                      <div className="truncate font-mono text-xs text-fg-3">{r.full_name}</div>
                    </div>
                    <Button size="sm" variant="secondary" disabled={picking === r.full_name}
                            onClick={() => pickRepo(r)} className="shrink-0">
                      {picking === r.full_name ? 'Adding…' : 'Add'}
                    </Button>
                  </div>
                ))}
              </div>
              {pickerError && <Alert tone="alarm" title={pickerError} className="mt-1" />}
            </div>
          )}
        </div>
      ) : (
        <form onSubmit={connect} className="space-y-3">
          <Field label="GitHub organization" id={`gh-org-${slug}`}>
            <Input placeholder="acme-inc" value={org} onChange={e => setOrg(e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Personal access token" id={`gh-token-${slug}`} hint="Needs the repo and read:org scopes.">
            <Input className="font-mono" type="password"
                   value={tokenVal} onChange={e => setTokenVal(e.target.value)} autoComplete="off" />
          </Field>
          {error && <Alert tone="alarm" title={error} />}
          <Button type="submit" size="md" variant="secondary" disabled={busy} className="w-full sm:w-auto"
                  leftIcon={<Plug className="h-4 w-4" />}>
            {busy ? 'Validating…' : 'Connect GitHub'}
          </Button>
        </form>
      )}
    </ConnectionPanel>
  )
}

function PosthogConnect({ slug, integration, onChange }: {
  slug: string
  integration: WorkspaceIntegration | undefined
  onChange: () => void
}) {
  const connected = integration?.status === 'connected'
  const [hostChoice, setHostChoice] = useState<string>('https://us.i.posthog.com')
  const [selfHost, setSelfHost] = useState('')
  const [projectKey, setProjectKey] = useState('')
  const [personalKey, setPersonalKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { confirm, confirmDialog } = useConfirm()

  async function connect(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    const host = hostChoice === '__self' ? selfHost.trim() : hostChoice
    if (!host || !projectKey.trim()) { setError('Host and project API key are required'); return }
    setBusy(true)
    try {
      await api.post(`/admin/workspaces/${slug}/integrations/posthog`, {
        host,
        project_api_key: projectKey.trim(),
        personal_api_key: personalKey.trim() || null,
      })
      setProjectKey(''); setPersonalKey(''); onChange()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Connection failed')
    } finally { setBusy(false) }
  }

  async function disconnect() {
    if (!(await confirm({
      title: 'Disconnect PostHog?',
      message: 'PostHog will be disconnected from this workspace.',
      confirmLabel: 'Disconnect',
      danger: true,
    }))) return
    try { await api.del(`/admin/workspaces/${slug}/integrations/posthog`); onChange() }
    catch (e) { alert(e instanceof Error ? e.message : 'Disconnect failed') }
  }

  return (
    <ConnectionPanel
      icon={<Activity className="h-4 w-4" />}
      title="PostHog"
      connected={connected}
      actions={connected ? (
        <RowActions
          label="PostHog connection actions"
          actions={[{ label: 'Disconnect PostHog', icon: <Unplug className="h-3.5 w-3.5" />, danger: true, onSelect: () => void disconnect() }]}
        />
      ) : undefined}
    >
      {confirmDialog}
      {connected ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <Badge mono>{integration?.host}</Badge>
          {integration?.project_api_key_last4 && <Badge tone="neutral" mono>key {integration.project_api_key_last4}</Badge>}
        </div>
      ) : (
        <form onSubmit={connect} className="space-y-3">
          <Field label="PostHog host" id={`ph-host-${slug}`}>
            <Select className="w-full" value={hostChoice} onChange={v => setHostChoice(v)}>
              {POSTHOG_HOSTS.map(h => <option key={h.value} value={h.value}>{h.label}</option>)}
            </Select>
          </Field>
          {hostChoice === '__self' && (
            <Field label="Self-hosted URL" id={`ph-self-${slug}`}>
              <Input className="font-mono" placeholder="https://posthog.your-domain.com"
                     value={selfHost} onChange={e => setSelfHost(e.target.value)} autoComplete="off" />
            </Field>
          )}
          <Field label="Project API key" id={`ph-project-${slug}`}>
            <Input className="font-mono" type="password" placeholder="phc_…"
                   value={projectKey} onChange={e => setProjectKey(e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Personal API key" id={`ph-personal-${slug}`} optional>
            <Input className="font-mono" type="password"
                   value={personalKey} onChange={e => setPersonalKey(e.target.value)} autoComplete="off" />
          </Field>
          {error && <Alert tone="alarm" title={error} />}
          <Button type="submit" size="md" variant="secondary" disabled={busy} className="w-full sm:w-auto"
                  leftIcon={<Plug className="h-4 w-4" />}>
            {busy ? 'Validating…' : 'Connect PostHog'}
          </Button>
        </form>
      )}
    </ConnectionPanel>
  )
}

function ConnectionsSection({ slug, onRepoAdded }: { slug: string; onRepoAdded: () => void }) {
  const [integrations, setIntegrations] = useState<WorkspaceIntegration[] | null>(null)

  const load = useCallback(async () => {
    try { setIntegrations(await api.get<WorkspaceIntegration[]>(`/admin/workspaces/${slug}/integrations`)) }
    catch { setIntegrations([]) }
  }, [slug])
  useEffect(() => { void load() }, [load])

  const gh = integrations?.find(i => i.kind === 'github')
  const ph = integrations?.find(i => i.kind === 'posthog')

  return (
    <SettingsSection title="Connections" level={3}>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <GithubConnect slug={slug} integration={gh} onChange={load} onRepoAdded={onRepoAdded} />
        <PosthogConnect slug={slug} integration={ph} onChange={load} />
      </div>
    </SettingsSection>
  )
}
