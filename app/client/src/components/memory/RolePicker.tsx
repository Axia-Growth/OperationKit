import { SegmentedControl } from '../ui'
import type { MemoryRole } from '../../../../shared/memory-access'

/* "Viewing as" / "Preview as" (obj 902314): pick the role whose view of the
   notes to show. The roles come from the server (owner, members, card
   workers, each chat bot working in this workspace), never invented here. */
export function RolePicker({
  roles,
  value,
  onChange,
  label = 'Viewing as',
}: {
  roles: MemoryRole[]
  value: string
  onChange: (key: string) => void
  label?: string
}) {
  if (roles.length === 0) return null
  return (
    <div className="flex min-w-0 max-w-full flex-col items-start gap-1.5 sm:flex-row sm:items-center sm:gap-2">
      <span className="shrink-0 text-label text-secondary">{label}</span>
      <SegmentedControl
        label={label}
        value={roles.some(r => r.key === value) ? value : roles[0].key}
        onChange={onChange}
        items={roles.map(r => ({ key: r.key, label: r.label }))}
        className="min-w-0 max-w-full"
      />
    </div>
  )
}
