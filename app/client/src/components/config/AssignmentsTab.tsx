/**
 * Assignments Settings tab — extracted from the old Config page (behavior frozen).
 *
 * Scope agents/skills to global / workspace / project / user. Mirrors the
 * credential scope-chooser UX from SecretsPage: a scope-type selector that
 * conditionally reveals workspace / project / userId inputs. Adds a
 * resource-type toggle (Agent | Skill) and a resource picker (agent dropdown
 * from the DB-backed agent registry via useAgents(); free-text for skills). Backend at
 * /api/resource-assignments (obj-2388) — this UI only surfaces it.
 */
import { useState, useEffect, useCallback, useRef } from 'react'
import { Plus, Trash2, KeyRound } from 'lucide-react'
import {
  Card, CardHeader, Button, Alert, EmptyState, Skeleton, useConfirm, cn,
} from '../ui'
import { useWorkspaces } from '../../hooks/useWorkspaces'
import { useAgents } from '../../hooks/useAgents'
import {
  type AgentContext,
  type ResourceAssignment,
  type ResourceType,
  type ResourceScopeType,
  type SetResourceAssignmentRequest,
} from '@operationkit/shared'
import { api, ApiError } from '../../lib/api'
import { inputCls } from './config-form'
import { Select } from '../ui/Select'
import { formatDateTime, humanize } from '../../lib/format'

const RESOURCE_SCOPE_LABELS: Record<ResourceScopeType, string> = {
  global: 'Global',
  workspace: 'Workspace',
  project: 'Project',
  user: 'User',
}

/** A person the picker offers (GET /admin/users). */
export interface AssignableUser { id: number; username: string; email?: string | null; role?: string }

/** How a person reads in the picker and in the list: their name, with the email when there is one. */
export function userLabel(u: AssignableUser): string {
  return u.email && u.email !== u.username ? `${u.username} (${u.email})` : u.username
}

/** Readable one-line label for an assignment's scope. */
function scopeLabel(a: ResourceAssignment, users: AssignableUser[] = []): string {
  switch (a.scopeType) {
    case 'global':
      return 'Everywhere'
    case 'workspace':
      return `Workspace: ${a.workspace ?? '—'}`
    case 'project':
      return `Project: ${a.workspace ?? '—'} / ${a.project ?? '—'}`
    case 'user':
    {
      const u = users.find(x => x.id === a.userId)
      return u ? `Person: ${u.username}` : `User #${a.userId ?? '—'}`
    }
    default:
      return humanize(a.scopeType as string)
  }
}

export function AssignmentsTab() {
  const { slugs: workspaceSlugs } = useWorkspaces()
  const { slugs: agentSlugs, loading: agentsLoading, labelOf: agentLabelOf } = useAgents()
  const { confirm, confirmDialog } = useConfirm()

  // Filter / form state.
  const [resourceType, setResourceType] = useState<ResourceType>('agent')
  const [scopeType, setScopeType] = useState<ResourceScopeType>('global')
  // Seeded from the bundled default roster, then reconciled once the registry
  // fetch lands — never an empty selection.
  const [agentId, setAgentId] = useState<AgentContext>(agentSlugs[0] ?? 'general')
  const [skillId, setSkillId] = useState('')
  const [workspace, setWorkspace] = useState('')
  const [project, setProject] = useState('')
  const [userId, setUserId] = useState('')

  // If the fetched roster doesn't contain the seeded selection (a custom
  // roster, or the bundled fallback was used), snap to the first real slug.
  useEffect(() => {
    if (!agentsLoading && agentSlugs.length && !agentSlugs.includes(agentId)) {
      setAgentId(agentSlugs[0])
    }
  }, [agentsLoading, agentSlugs, agentId])

  // obj 902853: the people on this install, for the Person picker.
  const [users, setUsers] = useState<AssignableUser[]>([])
  const [usersLoading, setUsersLoading] = useState(false)
  const [usersError, setUsersError] = useState('')

  const [assignments, setAssignments] = useState<ResourceAssignment[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)

  const needsWorkspace = scopeType === 'workspace' || scopeType === 'project'
  const needsProject = scopeType === 'project'
  const needsUser = scopeType === 'user'

  // Asked for once, the first time a person is needed (the picker, or a row scoped to a person).
  const usersAsked = useRef(false)
  const wantsUsers = needsUser || assignments.some(a => a.scopeType === 'user')
  useEffect(() => {
    if (!wantsUsers || usersAsked.current) return
    usersAsked.current = true
    setUsersLoading(true)
    api
      .get<AssignableUser[]>('/admin/users')
      .then(list => setUsers(Array.isArray(list) ? list : []))
      .catch(() => setUsersError('The list of people could not be loaded. Try again.'))
      .finally(() => setUsersLoading(false))
  }, [wantsUsers])

  const reload = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await api.get<ResourceAssignment[]>(
        `/resource-assignments?resourceType=${resourceType}`,
      )
      setAssignments(Array.isArray(data) ? data : [])
    } catch (err) {
      setError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Load failed')
      setAssignments([])
    } finally {
      setLoading(false)
    }
  }, [resourceType])

  useEffect(() => {
    void reload()
  }, [reload])

  async function handleCreate() {
    setError('')
    const resourceId = resourceType === 'agent' ? agentId : skillId.trim()
    if (!resourceId) {
      setError(resourceType === 'agent' ? 'Pick an agent.' : 'Enter a skill name.')
      return
    }
    if (needsWorkspace && !workspace) { setError('Select a workspace.'); return }
    if (needsProject && !project.trim()) { setError('Enter a project / repo.'); return }
    if (needsUser && !userId.trim()) { setError('Pick a person.'); return }

    setCreating(true)
    try {
      const body: SetResourceAssignmentRequest = {
        resourceType,
        resourceId,
        scopeType,
        workspace: needsWorkspace ? workspace : undefined,
        project: needsProject ? project.trim() : undefined,
        userId: needsUser ? Number(userId) : undefined,
      }
      await api.post<ResourceAssignment>('/resource-assignments', body)
      await reload()
    } catch (err) {
      setError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Create failed')
    } finally {
      setCreating(false)
    }
  }

  async function handleDelete(a: ResourceAssignment) {
    if (!(await confirm({
      title: 'Remove assignment?',
      message: `${a.resourceType} '${a.resourceId}' will no longer be scoped to ${scopeLabel(a, users)}.`,
      confirmLabel: 'Remove',
      danger: true,
    }))) return
    setError('')
    try {
      const p = new URLSearchParams({
        resourceType: a.resourceType,
        resourceId: a.resourceId,
        scopeType: a.scopeType,
      })
      if (a.workspace) p.set('workspace', a.workspace)
      if (a.project) p.set('project', a.project)
      if (a.userId != null) p.set('userId', String(a.userId))
      await api.del<void>(`/resource-assignments?${p.toString()}`)
      await reload()
    } catch (err) {
      setError(err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Delete failed')
    }
  }

  return (
    <div className="space-y-4">
      {/* Create form */}
      <Card>
        <CardHeader title="Assign agent / skill to a scope" />
        <div className="mt-3 flex flex-wrap items-end gap-3">
          {/* Resource type toggle */}
          <div>
            <span id="assign-resource-label" className="mb-1 block text-xs uppercase tracking-eyebrow text-fg-3">Resource</span>
            <div role="group" aria-labelledby="assign-resource-label" className="inline-flex rounded-md border border-line bg-surface-1 p-0.5">
              {(['agent', 'skill'] as ResourceType[]).map(rt => (
                <button
                  key={rt}
                  type="button"
                  onClick={() => setResourceType(rt)}
                  aria-pressed={resourceType === rt}
                  className={cn(
                    'rounded px-3 py-1.5 text-sm capitalize transition-colors',
                    resourceType === rt ? 'bg-surface-2 text-fg-0 shadow-pop ring-1 ring-line' : 'text-fg-2 hover:text-fg-0',
                  )}
                >
                  {rt}
                </button>
              ))}
            </div>
          </div>

          {/* Resource picker */}
          <div>
            <label htmlFor={resourceType === 'agent' ? 'assign-agent' : 'assign-skill'} className="mb-1 block text-xs uppercase tracking-eyebrow text-fg-3">
              {resourceType === 'agent' ? 'Agent' : 'Skill name'}
            </label>
            {resourceType === 'agent' ? (
              agentsLoading ? (
                <Skeleton className="h-8 w-48" />
              ) : (
                <Select
                  id="assign-agent"
                  aria-label="Agent"
                  value={agentId}
                  onChange={v => setAgentId(v)}
                >
                  {agentSlugs.map(a => (
                    <option key={a} value={a}>{agentLabelOf(a)}</option>
                  ))}
                </Select>
              )
            ) : (
              <input
                type="text"
                id="assign-skill"
                value={skillId}
                onChange={e => setSkillId(e.target.value)}
                placeholder="e.g. campaign-audit"
                className={cn(inputCls, 'w-48')}
              />
            )}
          </div>

          {/* Scope type */}
          <div>
            <label htmlFor="assign-scope" className="mb-1 block text-xs uppercase tracking-eyebrow text-fg-3">Scope</label>
            <Select
              id="assign-scope"
              aria-label="Scope"
              value={scopeType}
              onChange={v => setScopeType(v as ResourceScopeType)}
            >
              {(Object.keys(RESOURCE_SCOPE_LABELS) as ResourceScopeType[]).map(s => (
                <option key={s} value={s}>{RESOURCE_SCOPE_LABELS[s]}</option>
              ))}
            </Select>
          </div>

          {needsWorkspace && (
            <div>
              <label htmlFor="assign-workspace" className="mb-1 block text-xs uppercase tracking-eyebrow text-fg-3">Workspace</label>
              <Select
                id="assign-workspace"
                aria-label="Workspace"
                value={workspace}
                onChange={v => setWorkspace(v)}
              >
                <option value="">— select —</option>
                {workspaceSlugs.map(ws => (
                  <option key={ws} value={ws}>{ws}</option>
                ))}
              </Select>
            </div>
          )}

          {needsProject && (
            <div>
              <label htmlFor="assign-project" className="mb-1 block text-xs uppercase tracking-eyebrow text-fg-3">Project / repo</label>
              <input
                type="text"
                id="assign-project"
                value={project}
                onChange={e => setProject(e.target.value)}
                placeholder="e.g. my-app"
                className={cn(inputCls, 'w-48')}
              />
            </div>
          )}

          {needsUser && (
            <div>
              {/* obj 902853: a person picker. This was a raw numeric User ID box. */}
              <label htmlFor="assign-user" className="mb-1 block text-xs uppercase tracking-eyebrow text-fg-3">Person</label>
              <Select
                id="assign-user"
                aria-label="Person"
                value={userId}
                onChange={v => setUserId(v)}
              >
                <option value="">{usersLoading ? 'Loading people…' : 'Pick a person'}</option>
                {users.map(u => (
                  <option key={u.id} value={String(u.id)}>{userLabel(u)}</option>
                ))}
              </Select>
              {usersError && <p className="mt-1 text-xs text-fg-3">{usersError}</p>}
            </div>
          )}

          <Button variant="primary" onClick={handleCreate} loading={creating} leftIcon={<Plus className="h-4 w-4" />}>
            Assign
          </Button>
        </div>
        <p className="mt-3 text-xs text-fg-3">
          When a resource has any assignment, sessions matching the scope are restricted to the
          assigned resources; resources with no assignments stay available everywhere.
        </p>
      </Card>

      {error && <Alert tone="alarm">{error}</Alert>}

      {/* Existing assignments */}
      <Card inset>
        <div className="border-b border-line px-4 py-3">
          <h3 className="font-display text-base font-semibold text-fg-0 capitalize">{resourceType} assignments</h3>
        </div>
        {loading ? (
          <div className="space-y-2 p-4">
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-5 w-full" />
            ))}
          </div>
        ) : assignments.length === 0 ? (
          <EmptyState
            icon={<KeyRound className="h-5 w-5" />}
            title="No assignments"
            description={`No ${resourceType}s are scoped yet — all ${resourceType}s are available everywhere.`}
          />
        ) : (
          <table className="w-full text-sm">
            <thead className="border-b border-line">
              <tr className="text-left text-xs text-fg-3">
                <th className="px-4 py-2 font-medium">Resource</th>
                <th className="px-4 py-2 font-medium">Scope</th>
                <th className="px-4 py-2 font-medium">Created</th>
                <th className="px-4 py-2 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {assignments.map(a => (
                <tr key={a.id} className="border-b border-line last:border-b-0 hover:bg-surface-3">
                  <td className="px-4 py-2 font-mono text-fg-1">{a.resourceId}</td>
                  <td className="px-4 py-2 text-xs text-fg-2">{scopeLabel(a, users)}</td>
                  <td className="px-4 py-2 text-xs text-fg-3"><span title={formatDateTime(a.createdAt).title}>{formatDateTime(a.createdAt).label}</span></td>
                  <td className="px-4 py-2 text-right">
                    <Button variant="danger" size="sm" onClick={() => handleDelete(a)} leftIcon={<Trash2 className="h-3.5 w-3.5" />}>
                      Remove
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {confirmDialog}
    </div>
  )
}
