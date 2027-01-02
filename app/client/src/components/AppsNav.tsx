import { useEffect, useState } from 'react'
import { LayoutGrid } from 'lucide-react'
import { api } from '../lib/api'
import { cn } from './ui/cn'
import { FOCUS_RING } from './ui/Button'

/* Apps (obj 905401): the apps in apps/<slug>/ this person may use, from
   GET /api/apps. Each one opens in its own browser tab at /apps/<slug>/.
   Nothing is drawn when the person has no apps. */

export interface MyApp {
  slug: string
  name: string
  icon: string
  description: string
  url: string
  workspaces: string[]
}

/** The signed-in person's apps. One request per sign-in; [] until it answers or if it fails. */
export function useMyApps(enabled: boolean): MyApp[] {
  const [apps, setApps] = useState<MyApp[]>([])
  useEffect(() => {
    if (!enabled) { setApps([]); return }
    let live = true
    api.get<{ apps?: MyApp[] }>('/apps')
      .then(r => { if (live) setApps(Array.isArray(r?.apps) ? r.apps.filter(a => a && typeof a.slug === 'string' && typeof a.url === 'string' && a.url.startsWith('/apps/')) : []) })
      .catch(() => { if (live) setApps([]) })
    return () => { live = false }
  }, [enabled])
  return apps
}

export function AppGlyph({ app, className }: { app: Pick<MyApp, 'icon'>; className?: string }) {
  return app.icon
    ? <span aria-hidden="true" className={cn('flex h-4 w-4 shrink-0 items-center justify-center text-caption leading-none', className)}>{app.icon}</span>
    : <LayoutGrid aria-hidden="true" className={cn('h-4 w-4 shrink-0', className)} />
}

/** The "Apps" block of the desktop sidebar. */
export function AppsSidebarSection({ apps, collapsed }: { apps: MyApp[]; collapsed: boolean }) {
  if (apps.length === 0) return null
  return (
    <nav aria-label="Apps" data-testid="sidebar-apps" className={cn('mb-1 flex flex-col gap-0.5', collapsed && 'items-center')}>
      {!collapsed && <span className="px-2 pb-0.5 text-caption text-tertiary">Apps</span>}
      {apps.map(app => (
        <a
          key={app.slug}
          href={app.url}
          target="_blank"
          rel="noopener noreferrer"
          title={collapsed ? `${app.name} (opens in a new tab)` : undefined}
          aria-label={`${app.name} (opens in a new tab)`}
          data-testid={`sidebar-app-${app.slug}`}
          className={cn(
            'flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-label text-secondary transition-colors duration-fast hover:bg-hover hover:text-primary',
            collapsed && 'justify-center',
            FOCUS_RING,
          )}
        >
          <AppGlyph app={app} />
          {!collapsed && <span aria-hidden="true" className="min-w-0 flex-1 truncate text-left">{app.name}</span>}
        </a>
      ))}
    </nav>
  )
}
