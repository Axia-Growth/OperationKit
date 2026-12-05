import { useMemo } from 'react'
import { Alert, Skeleton, SectionLabel, cn } from '../ui'
import { useKbResource } from '../../lib/kbResource'
import { kbAccessSpec } from '../../lib/kbContextData'
import { ACCESS_LABEL, previewFor, type FolderAccess } from '../../../../shared/memory-access'
import { RolePicker } from './RolePicker'
import { folderTag } from './memoryView'

const CELL_TONE: Record<FolderAccess, string> = {
  edit: 'text-primary',
  read: 'text-secondary',
  some: 'text-secondary',
  none: 'text-tertiary',
}

/* MemoryAccessView — "Tags and access" (obj 902314, Figma 65:2481): what each
   role can and cannot see. Rows are the top folders of the workspace's
   knowledge folder (a note's folder is its tag today: access follows folders
   on the server), columns are the roles from GET /api/kb-wiki/graph/access.
   "Preview as" picks one role and says what it would see. Read-only. */
export function MemoryAccessView({
  workspace,
  viewAs,
  onViewAsChange,
  refreshKey = 0,
}: {
  workspace: string
  viewAs: string
  onViewAsChange: (key: string) => void
  refreshKey?: number
}) {
  const res = useKbResource(workspace ? kbAccessSpec(workspace) : null, { refreshKey })
  const data = res.data
  const roles = useMemo(() => data?.roles ?? [], [data])
  const role = roles.find(r => r.key === viewAs) ?? roles[0] ?? null
  const preview = data && role ? previewFor(role.key, data.folders) : null

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-3 sm:p-5 [&>*]:shrink-0">
      <div className="flex flex-col gap-1">
        <h2 className="text-title text-primary">Who can see what</h2>
        <p className="max-w-[72ch] text-body-sm text-secondary">
          A note&apos;s folder is its tag. Everyone who can open a folder sees every note in it, so moving a note to
          another folder changes who sees it. Bots see only the folders their file lists.
        </p>
      </div>

      {res.loading && !data && (
        <div className="flex flex-col gap-3" aria-busy="true">
          <span className="sr-only">Loading who can see what…</span>
          <Skeleton className="h-8 w-80 max-w-full" />
          <Skeleton className="h-64 w-full rounded-lg" />
        </div>
      )}
      {res.error && !data && <Alert tone="alarm" title="Couldn't load who can see what">{res.error}</Alert>}

      {data && (
        <>
          <RolePicker roles={roles} value={role?.key ?? ''} onChange={onViewAsChange} label="Preview as" />

          {data.folders.length === 0 ? (
            <p className="text-body-sm text-tertiary">There are no notes in this workspace yet.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-line-default">
              <table className="w-full min-w-[560px] border-collapse whitespace-nowrap text-left">
                <caption className="sr-only">What each role can open, by tag</caption>
                <thead>
                  <tr className="border-b border-line-default">
                    <th scope="col" className="px-3 py-2 text-caption font-medium text-secondary">Tag</th>
                    <th scope="col" className="px-3 py-2 text-right text-caption font-medium text-secondary">Notes</th>
                    {roles.map(r => (
                      <th
                        key={r.key}
                        scope="col"
                        className={cn('px-3 py-2 text-caption font-medium text-secondary', r.key === role?.key && 'bg-inset text-primary')}
                      >
                        {r.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.folders.map(f => (
                    <tr key={f.folder} className="border-b border-line-default last:border-b-0">
                      <th scope="row" className="px-3 py-2.5 text-body-sm font-medium text-primary">{folderTag(f.folder, true)}</th>
                      <td className="px-3 py-2.5 text-right text-body-sm tabular-nums text-secondary">{f.notes}</td>
                      {roles.map(r => {
                        const a = f.access[r.key] ?? { mode: 'none' as const, open: 0 }
                        return (
                          <td
                            key={r.key}
                            className={cn('px-3 py-2.5 text-body-sm', CELL_TONE[a.mode], r.key === role?.key && 'bg-inset')}
                          >
                            {a.mode === 'some' ? `${a.open} of ${f.notes} notes` : ACCESS_LABEL[a.mode]}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {role && preview && (
            <div className="rounded-lg border border-line-default bg-inset px-4 py-3" aria-live="polite">
              <p className="text-body-strong text-primary">Previewing as {role.label}</p>
              <p className="text-body-sm text-secondary">
                {preview.sees === preview.total
                  ? `Sees all ${preview.total} note${preview.total === 1 ? '' : 's'}.`
                  : `Sees ${preview.sees} of ${preview.total} notes. ${preview.hiddenFolders > 0 ? `${preview.hiddenFolders} tag${preview.hiddenFolders === 1 ? ' is' : 's are'} hidden, and links` : 'Links'} to hidden notes disappear from the graph.`}
              </p>
            </div>
          )}

          <section className="flex flex-col gap-2">
            <SectionLabel>About these roles</SectionLabel>
            <ul className="flex flex-col">
              {roles.map(r => (
                <li key={r.key} className="flex flex-col gap-0.5 border-b border-line-default py-2 last:border-b-0 sm:flex-row sm:gap-3">
                  <span className="shrink-0 text-body-sm font-medium text-primary sm:w-48">
                    {r.label}
                    {typeof r.people === 'number' && <span className="font-normal text-tertiary"> · {r.people} {r.people === 1 ? 'person' : 'people'}</span>}
                  </span>
                  <span className="text-body-sm text-secondary">{r.who}</span>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
    </div>
  )
}
