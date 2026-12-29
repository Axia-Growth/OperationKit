/**
 * One Settings app, grouped into sections (obj 904936):
 *
 *   Overview     the landing page (/settings): one card per section
 *   Connections  API & MCP | Integrations | Secrets | Email | Notifications
 *   Team         Workspaces
 *   Automation   Models | Full Auto | Browser | Knowledge search
 *   Appearance   Branding | Phone app
 *
 * The section row sits above the tab row; the tab row shows only the tabs of
 * the section in view. Grouping is navigation only: every tab keeps its content
 * and its address (/settings/<key>), and admin-only tabs stay admin-only (see
 * settingsSections.ts for the map).
 *
 * Agents & Skills is NOT a Settings tab (obj 900684): it was a second copy of
 * the registry that already lives on the Agents & Skills page (/agents). The old
 * /settings/agents-skills URL redirects there (LEGACY_REDIRECTS in lib/routes.ts).
 *
 * Sprint 4b reorg (obj 900496): renamed from the earlier You / Connectors /
 * Secrets / Seats / Org / Agents / Platform set — see
 * docs/settings/SPRINT-4B-REORG.md for the why. Old bookmarks still work via
 * the redirects below.
 *
 * obj 900686: the Platform tab is gone. '/settings/platform' has redirected to
 * Jobs since obj 900495 (LEGACY_REDIRECTS), so the tab was only a link to Jobs.
 * Its last piece, the queue auto-start switch, now lives on the Jobs page.
 */
import { Suspense, useEffect, useState, type ReactNode } from 'react'
import { Link, Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { Button, PageContainer, PageHeader, Skeleton, SkeletonText, Tabs, cn } from '../ui'
import { canManageSharedSecrets } from '../../lib/secretsAccess'
import { isSettingsTabLoaded, preloadSettingsTab, preloadSettingsTabsWhenIdle } from './settingsTabPreload'
import { LEGACY_SETTINGS_TABS, OVERVIEW, sectionOfTab, settingsTabRoute, visibleSettingsSections } from './settingsSections'
import { SettingsOverview } from './SettingsOverview'

/** Placeholder for a tab whose code is still loading: a section title and a
    couple of rows, in the page's own width, under the tabs that stay put. */
export function SettingsTabSkeleton() {
  return (
    <div data-testid="settings-tab-skeleton" className="flex flex-col gap-4" aria-busy="true" aria-label="Loading">
      <Skeleton className="h-5 w-40" />
      <div className="flex flex-col gap-3 rounded-md border border-line bg-surface-1 p-4">
        <Skeleton className="h-4 w-1/3" />
        <SkeletonText lines={3} />
      </div>
      <div className="flex flex-col gap-3 rounded-md border border-line bg-surface-1 p-4">
        <Skeleton className="h-4 w-1/4" />
        <SkeletonText lines={2} />
      </div>
    </div>
  )
}

const SECRETS = 'secrets'
const OVERVIEW_COPY = 'Everything you can set up here, by section.'

export function SettingsPage() {
  const { user } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  const isGlobalAdmin = user?.role === 'admin'
  const canSharedSecrets = canManageSharedSecrets(user)

  const sections = visibleSettingsSections(isGlobalAdmin)
  const allTabs = sections.flatMap(s => s.tabs)

  // /settings is the Overview; /settings/<key> is a tab.
  const segment = location.pathname.split('/')[2] || OVERVIEW
  const allowed = new Set(allTabs.map(t => t.key))
  const tabKeys = allTabs.map(t => t.key).join(',')

  // obj 902550: fetch every tab's code once the page is idle, so the first
  // switch finds it loaded instead of waiting on the network.
  useEffect(() => preloadSettingsTabsWhenIdle(tabKeys.split(',')), [tabKeys])

  // The router navigates in a transition, which keeps the OLD tab selected
  // until the new one can render. A tab whose code is already here renders in
  // the same frame, so it just navigates. One whose code is still on the way
  // is selected at once with a skeleton under it (`pending`), cleared as soon
  // as the URL moves (to that tab, or anywhere else, e.g. Back).
  const [pending, setPending] = useState<string | null>(null)
  useEffect(() => setPending(null), [segment])
  // Old bookmarks: the tab moved or was renamed, so send them to where it lives now.
  const legacy = Object.hasOwn(LEGACY_SETTINGS_TABS, segment) ? LEGACY_SETTINGS_TABS[segment] : null
  if (legacy) {
    return <Navigate to={{ pathname: settingsTabRoute(legacy), search: segment === 'test-credentials' ? '' : location.search }} replace />
  }
  // /settings/overview is the same page as /settings.
  if (segment === OVERVIEW && location.pathname.replace(/\/+$/, '') !== '/settings') {
    return <Navigate to="/settings" replace />
  }
  // Not a tab, or not one this person may open: the Overview.
  if (segment !== OVERVIEW && !allowed.has(segment)) {
    return <Navigate to="/settings" replace />
  }

  // The tab the page shows: the clicked one while its code loads.
  const shown = pending ?? segment
  const section = shown === OVERVIEW ? null : sectionOfTab(sections, shown)
  const shownTab = allTabs.find(t => t.key === shown)

  // The section row: Overview, then one entry per section. A section opens on
  // its first tab, so one click always lands on content.
  const sectionLink = (key: string, label: string, to: string, active: boolean, firstTab?: string) => (
    <li key={key}>
      <Link
        to={to}
        aria-current={active ? 'page' : undefined}
        data-testid={`settings-section-${key}`}
        onPointerEnter={firstTab ? () => void preloadSettingsTab(firstTab)?.catch(() => {}) : undefined}
        onFocus={firstTab ? () => void preloadSettingsTab(firstTab)?.catch(() => {}) : undefined}
        onClick={() => {
          if (!firstTab) return
          void preloadSettingsTab(firstTab)?.catch(() => {})
          setPending(firstTab === segment || isSettingsTabLoaded(firstTab) ? null : firstTab)
        }}
        className={cn(
          'inline-flex h-11 items-center rounded-md border px-3 text-sm font-medium tracking-tight transition-colors duration-fast ease-out sm:h-8',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus',
          active
            ? 'border-line bg-surface-2 text-fg-0 shadow-pop'
            : 'border-transparent text-fg-2 hover:text-fg-0',
        )}
      >
        {label}
      </Link>
    </li>
  )
  const sectionRow = (
    <nav aria-label="Settings sections" data-testid="settings-sections">
      <ul className="flex flex-wrap gap-1 rounded-md border border-line bg-surface-3 p-1 sm:inline-flex">
        {sectionLink(OVERVIEW, 'Overview', '/settings', shown === OVERVIEW)}
        {sections.map(s => sectionLink(s.key, s.label, settingsTabRoute(s.tabs[0].key), section?.key === s.key, s.tabs[0].key))}
      </ul>
    </nav>
  )

  const tabRow = (content: ReactNode) => (
    <>
      {sectionRow}
      {section ? (
        <div className="mt-4">
          <Tabs
            items={section.tabs.map(t => ({ key: t.key, label: t.label }))}
            value={shown}
            onChange={key => {
              void preloadSettingsTab(key)?.catch(() => {})
              setPending(key === segment || isSettingsTabLoaded(key) ? null : key)
              navigate(settingsTabRoute(key))
            }}
            onTabIntent={key => void preloadSettingsTab(key)?.catch(() => {})}
            label={`${section.label} settings`}
            activation="manual"
            panelClassName="mt-5"
          >
            <div data-testid="settings-content" className="w-full min-w-0">
              {content}
            </div>
          </Tabs>
        </div>
      ) : (
        <div data-testid="settings-content" className="mt-5 w-full min-w-0">
          {content}
        </div>
      )}
    </>
  )

  return (
    // One content width for every tab (polish F5, obj 900806): the 1200px reading
    // width, and no tab sets its own cap. Before, Models / API & MCP /
    // Integrations stopped at ~790–920px while Secrets / Workspaces / Branding
    // ran to 1600px, so the page jumped as you switched tabs.
    <PageContainer width="default" scroll="page">
      <PageHeader
        title="Settings"
        description={
          shown === SECRETS && !canSharedSecrets
            ? 'Your own secrets. Stored encrypted; never shown again after you save them.'
            : shown === OVERVIEW ? OVERVIEW_COPY : shownTab?.copy || 'Your settings.'
        }
        actions={
          isGlobalAdmin ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="settings-setup-link"
              onClick={() => navigate('/setup')}
            >
              Setup checklist
            </Button>
          ) : undefined
        }
      />
      {/* The Suspense boundary sits OUTSIDE the tabs on purpose. Tabs renders
          the content inside the selected tab's panel, so anything inside it is
          remounted on every switch, and a freshly mounted boundary always shows
          its fallback (for at least React's 300ms reveal throttle), even when
          the tab's code is already here. Out here it stays mounted, so a switch
          keeps the current content until the next tab can render, and a deep
          link or reload still gets the tabs with a skeleton under them. */}
      <Suspense fallback={tabRow(<SettingsTabSkeleton />)}>
        {tabRow(
          pending !== null ? <SettingsTabSkeleton />
            // The Overview is the index route's element too (App.tsx), but it is drawn
            // here directly: its code is part of this page, so landing never waits on it.
            : segment === OVERVIEW ? <SettingsOverview />
              : <Outlet />,
        )}
      </Suspense>
    </PageContainer>
  )
}
