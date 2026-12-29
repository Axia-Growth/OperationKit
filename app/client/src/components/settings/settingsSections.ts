/**
 * Settings sections (obj 904936). Settings had 12 tabs in one row; they are now
 * grouped into four sections, with an Overview as the landing page.
 *
 * Grouping changes navigation only. Every tab keeps its content and its address
 * (`/settings/<key>`), so old links and bookmarks open the same tab, and an
 * admin-only tab stays admin-only: a section with no tab the person may open is
 * not shown at all.
 */
export const OVERVIEW = 'overview'

export type SettingsSectionKey = 'connections' | 'team' | 'automation' | 'appearance'

export interface SettingsTabDef {
  /** The URL segment: /settings/<key>. Never renamed here. */
  key: string
  label: string
  /** One line on what is in the tab (page header and Overview). */
  copy: string
  /** Only a global admin sees it. */
  adminOnly?: boolean
}

export interface SettingsSectionDef {
  key: SettingsSectionKey
  label: string
  /** One line on what is in the section (Overview card). */
  copy: string
  tabs: SettingsTabDef[]
}

export const SETTINGS_SECTIONS: readonly SettingsSectionDef[] = [
  {
    key: 'connections',
    label: 'Connections',
    copy: 'How this install talks to the outside: keys, connected accounts, secrets, email and phone alerts.',
    tabs: [
      { key: 'api-mcp', label: 'API & MCP', copy: 'Connect a coding agent, your API key, MCP agent keys, and webhooks.' },
      { key: 'integrations', label: 'Integrations', copy: 'Accounts agents can work in for you, like GitHub and Google Workspace.' },
      // Everyone gets Secrets since obj 900681: "Mine" is for every user; the
      // Shared / Test credentials sub-tabs stay admin-only inside SettingsSecrets.
      { key: 'secrets', label: 'Secrets', copy: 'Your own secrets, shared workspace secrets, and reviewer test credentials.' },
      { key: 'email', label: 'Email', copy: 'Outbound mail and onboarding notifications.', adminOnly: true },
      { key: 'notifications', label: 'Notifications', copy: 'Phone alerts when a card needs a person: Telegram, or a webhook to any other app.', adminOnly: true },
    ],
  },
  {
    key: 'team',
    label: 'Team',
    copy: 'Workspaces and the people who can see them.',
    tabs: [
      { key: 'workspaces', label: 'Workspaces', copy: 'Workspaces and users.', adminOnly: true },
    ],
  },
  {
    key: 'automation',
    label: 'Automation',
    copy: 'What agents run on and how much they do without asking.',
    tabs: [
      { key: 'models', label: 'Models', copy: 'Subscription seats, API-key providers, and which model runs by default.', adminOnly: true },
      { key: 'full-auto', label: 'Full Auto', copy: 'Stop everyday asks in a workspace. Off by default; hard stops always still ask.', adminOnly: true },
      { key: 'browser', label: 'Browser', copy: 'The sandboxed browser that AI reviews and chat bots use: is it running, and did its last check pass.', adminOnly: true },
      { key: 'knowledge-search', label: 'Knowledge search', copy: 'How knowledge search matches pages by meaning, and the state of its index.', adminOnly: true },
    ],
  },
  {
    key: 'appearance',
    label: 'Appearance',
    copy: 'How the app looks and where it opens.',
    tabs: [
      { key: 'branding', label: 'Branding', copy: 'Logo, colors, and name shown across the app.', adminOnly: true },
      // obj 902333: everyone, since every person can put the app on their phone.
      { key: 'phone-app', label: 'Phone app', copy: 'Put the app on your phone Home Screen so it opens as an app, not a browser tab.' },
    ],
  },
]

/** The sections this person sees, each with only the tabs they may open. */
export function visibleSettingsSections(isGlobalAdmin: boolean): SettingsSectionDef[] {
  return SETTINGS_SECTIONS
    .map(s => ({ ...s, tabs: s.tabs.filter(t => isGlobalAdmin || !t.adminOnly) }))
    .filter(s => s.tabs.length > 0)
}

/** The section a tab key belongs to (among the given sections), or null. */
export function sectionOfTab(sections: readonly SettingsSectionDef[], tabKey: string): SettingsSectionDef | null {
  return sections.find(s => s.tabs.some(t => t.key === tabKey)) ?? null
}

/**
 * Old bookmarks from before the sprint 4b reorg (obj 900496), plus the older
 * Account / Test-credentials ones, and Org → Workspaces (obj 900758).
 */
export const LEGACY_SETTINGS_TABS: Readonly<Record<string, string>> = {
  account: 'api-mcp',
  you: 'api-mcp',
  connectors: 'integrations',
  seats: 'models',
  org: 'workspaces',
  'test-credentials': 'secrets',
}

export const settingsTabRoute = (key: string) => `/settings/${key}`
