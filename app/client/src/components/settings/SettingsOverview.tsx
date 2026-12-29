/**
 * Settings → Overview (obj 904936): the landing page of Settings.
 *
 * One short card per section saying what is in it, with a link to each tab, and
 * a plain status where one is cheap to read (one existing GET each, and only
 * for a tab the person may open). A status that cannot be read is simply left
 * out: the Overview never shows an error for a tab it only links to. No setting
 * lives here.
 */
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import type { McpOAuthStatus } from '@operationkit/shared'
import { api } from '../../lib/api'
import { emailApi } from '../../lib/email'
import { Badge, Card } from '../ui'
import { AutonomyLinks } from './AutonomyLinks'
import { useAuth } from '../../context/AuthContext'
import { settingsTabRoute, visibleSettingsSections } from './settingsSections'

type Tone = 'verify' | 'amber' | 'neutral'
interface TabStatus { text: string; tone: Tone }

/** The cheap statuses: tab key → the one request that answers it. */
const STATUS_LOADERS: Record<string, () => Promise<TabStatus | null>> = {
  email: async () => {
    const s = await emailApi.get()
    if (!s) return null
    return s.configured ? { text: 'Email: set up', tone: 'verify' } : { text: 'Email: not set up', tone: 'amber' }
  },
  'api-mcp': async () => {
    const s = await api.get<McpOAuthStatus>('/oauth/status')
    if (!s || typeof s.enabled !== 'boolean') return null
    return s.enabled ? { text: 'MCP sign-in: on', tone: 'verify' } : { text: 'MCP sign-in: off', tone: 'neutral' }
  },
  'full-auto': async () => {
    const s = await api.get<{ workspaces?: { on_count?: number }[] }>('/admin/full-auto')
    if (!s || !Array.isArray(s.workspaces)) return null
    const on = s.workspaces.reduce((n, w) => n + (w.on_count ?? 0), 0)
    return on > 0 ? { text: `Full Auto: on for ${on} bot${on === 1 ? '' : 's'}`, tone: 'verify' } : { text: 'Full Auto: off', tone: 'neutral' }
  },
}

const LINK_CLS = 'font-medium text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus rounded-sm'

export function SettingsOverview() {
  const { user } = useAuth()
  const isGlobalAdmin = user?.role === 'admin'
  // Only what this person may open: an admin-only tab has no link and no card here.
  const sections = visibleSettingsSections(isGlobalAdmin)
  const [status, setStatus] = useState<Record<string, TabStatus>>({})
  const keys = sections.flatMap(s => s.tabs.map(t => t.key)).filter(k => k in STATUS_LOADERS).join(',')

  useEffect(() => {
    let live = true
    for (const key of keys ? keys.split(',') : []) {
      STATUS_LOADERS[key]().then(
        st => { if (live && st) setStatus(prev => ({ ...prev, [key]: st })) },
        () => { /* no status for this tab; the tab itself reports its own errors */ },
      )
    }
    return () => { live = false }
  }, [keys])

  return (
    <div data-testid="settings-overview" className="flex flex-col gap-4">
      <div className="grid gap-4 md:grid-cols-2">
        {sections.map(s => (
          <Card key={s.key} className="flex flex-col gap-3" aria-labelledby={`settings-overview-${s.key}`} data-testid={`settings-overview-${s.key}`}>
            <div>
              <h2 id={`settings-overview-${s.key}`} className="font-display text-lg font-semibold tracking-tight text-fg-0">{s.label}</h2>
              <p className="mt-1 text-sm text-fg-2">{s.copy}</p>
            </div>
            <ul className="flex flex-col gap-2.5">
              {s.tabs.map(t => (
                <li key={t.key} className="text-sm">
                  <span className="flex flex-wrap items-center gap-2">
                    <Link to={settingsTabRoute(t.key)} className={LINK_CLS} data-testid={`settings-overview-link-${t.key}`}>{t.label}</Link>
                    {status[t.key] && (
                      <span data-testid={`settings-overview-status-${t.key}`}><Badge tone={status[t.key].tone}>{status[t.key].text}</Badge></span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-xs leading-relaxed text-fg-2">{t.copy}</span>
                </li>
              ))}
            </ul>
          </Card>
        ))}
      </div>
      {/* Every link in the block is an admin page, so only an admin gets it. */}
      {isGlobalAdmin && (
        <Card className="flex flex-col gap-2" aria-labelledby="settings-overview-autonomy" data-testid="settings-overview-autonomy">
          <div>
            <h2 id="settings-overview-autonomy" className="font-display text-lg font-semibold tracking-tight text-fg-0">Autonomy</h2>
            <p className="mt-1 text-sm text-fg-2">
              How much agents do without asking you. Each setting stays where it is; these links take you to all of them.
            </p>
          </div>
          <AutonomyLinks />
        </Card>
      )}
    </div>
  )
}
