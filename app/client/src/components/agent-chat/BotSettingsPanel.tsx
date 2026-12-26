import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api } from '../../lib/api'
import { Alert, Button, Tabs, cn, type TabItem } from '../ui'
import { HighAgencySection } from './HighAgencySection'
import { AgentSharingSection } from './AgentSharingSection'
import { AgentIdentitySection } from './AgentIdentitySection'
import { AgentActivitySection } from './AgentActivitySection'
import { CardWakesSection } from './CardWakesSection'
import { LongRepliesSection } from './LongRepliesSection'
import { DevOpsSection, DEV_OPS_BOT_SLUG } from './DevOpsSection'
import { RepoRightsSection } from './RepoRightsSection'
import { WorkspaceAccessSection } from './WorkspaceAccessSection'
import { FullAccessSection } from './FullAccessSection'
import { AutonomySection } from './AutonomySection'
import { AgentSecretAccessPane } from './AgentSecretAccessPane'
import { DelegationSection } from './DelegationSection'
import { AgentForm } from '../agent-builder/AgentForm'
import { AgentReachPanel } from '../agent-builder/AgentReachPanel'
import {
  PROVIDER_LABELS,
  type AgentsResponse,
  type BotConfigPatch,
  type ChatAgentInfo,
  type ProviderId,
  type ToolCatalogEntry,
  type ToolGroup,
} from './types'
import { Select } from '../ui/Select'
import { ModelPicker } from '../ModelPicker'
import { chatProviderOptions, modelMatchesProvider, modelOptionLabel, providerForModel } from '../../lib/model-options'
import type { ModelRow } from '@operationkit/shared'

/* A bot's settings, on the bot's own page (obj 900671).

   Before this, a bot's model, provider and tools could only be changed by
   editing its agent file on the server. Now an admin sets them here:
     - Default model (+ AI provider): which model answers this bot.
     - Tools: tick exactly the tools this bot may use, or switch on
       "All tools" to give it every tool, including ones added later.
   Saving writes an override on the server (the agent file is never touched);
   "Reset to file" removes the override. Everyone else sees the same panel
   read-only, so a person can tell what a bot can do before asking it.

   High Agency (obj 900748) has its own tab and its own Save: it is a
   schedule, not a model/tools override, so "Reset to file" never touches it.

   obj 902560: one tab per section (the shared Settings tab row) instead of one
   long page with a "Jump to" list. Layout only: every section stays MOUNTED and
   the inactive ones are hidden, so switching is instant (nothing reloads) and
   an unsaved edit in one tab is still there after a look at another. Each
   section keeps its own Save. DevOps and Repo rights exist only for the Dev
   bot, exactly where those sections render anything.

   L-27 B4 (obj 902853): this panel is the ONE agent drawer. Two tabs were added
   in front: Profile (the form that edits the agent's name, role, avatar,
   instructions, workspaces and memory folders) and What it can reach (the live
   summary). The rarely used sections (Card wakes, Long replies, and for the Dev
   agent DevOps and Repo rights) moved behind one Advanced tab with its own
   small row. Regrouping only: every section is the same component with the
   same Save, the same routes and the same permission checks as before.

   Oz fix 7/8 (obj 904181): High Agency no longer has its own tab. It sits in the
   Autonomy tab, under the level picker, with a plain note that it is a
   scheduled wake-up and not a permission. It is the same component with the
   same Save; a link to the old `high-agency` tab opens Autonomy and scrolls to
   it. */

export type BotSettingsTab =
  | 'profile' | 'reach' | 'sharing' | 'identity' | 'activity' | 'autonomy'
  | 'model' | 'workspaces' | 'full-access' | 'secrets' | 'delegation'
  | 'high-agency' | 'card-wakes' | 'long-replies' | 'dev-ops' | 'repo-rights'

/** Every section. `devOnly` = it renders only for the Dev agent; `advanced` = it sits behind the Advanced tab;
    `under` = it has no tab of its own and shows inside that tab. */
export const BOT_SETTINGS_TABS: Array<{ key: BotSettingsTab; label: string; devOnly?: boolean; advanced?: boolean; multiplayerOnly?: boolean; under?: BotSettingsTab }> = [
  { key: 'profile', label: 'Profile' },
  { key: 'reach', label: 'What it can reach' },
  // obj 903028: only while the multiplayer switch is on (the agent carries `access`).
  { key: 'sharing', label: 'Sharing', multiplayerOnly: true },
  // obj 903028 phase 6: a Team agent's own mailbox (same switch).
  { key: 'identity', label: 'Identity', multiplayerOnly: true },
  // obj 903028 phase 9: the agent's audit log (same switch).
  { key: 'activity', label: 'Activity', multiplayerOnly: true },
  // obj 902855: the one Autonomy Ladder, with the Secrets switch beside it.
  { key: 'autonomy', label: 'Autonomy' },
  { key: 'model', label: 'Model and tools' },
  { key: 'workspaces', label: 'Workspace access' },
  { key: 'full-access', label: 'Full access' },
  { key: 'secrets', label: 'Secret access' },
  { key: 'delegation', label: 'Approve on my behalf' },
  // obj 904181: a scheduled wake-up, shown inside the Autonomy tab (not a tab of its own).
  { key: 'high-agency', label: 'High Agency', under: 'autonomy' },
  { key: 'card-wakes', label: 'Card wakes', advanced: true },
  { key: 'long-replies', label: 'Long replies', advanced: true },
  { key: 'dev-ops', label: 'DevOps', devOnly: true, advanced: true },
  { key: 'repo-rights', label: 'Repo rights', devOnly: true, advanced: true },
]

/** The key of the tab that holds the rarely used sections. */
export const ADVANCED_TAB = 'advanced'

export function isBotSettingsTab(v: string | null | undefined): v is BotSettingsTab {
  return !!v && BOT_SETTINGS_TABS.some(t => t.key === v)
}

const GROUP_LABELS: Record<ToolGroup, string> = {
  web: 'Web',
  app: 'This app',
  knowledge: 'Knowledge',
  board: 'Board',
  images: 'Images',
  bots: 'Other agents',
  connectors: 'Email & calendar',
  integrations: 'Integrations',
  secrets: 'Secrets',
  sandbox: 'Card sandbox and browser',
}

const GROUP_ORDER: ToolGroup[] = ['web', 'app', 'knowledge', 'board', 'images', 'bots', 'connectors', 'integrations', 'secrets', 'sandbox']

type Meta = Pick<AgentsResponse, 'tool_catalog' | 'models' | 'model_suggestions' | 'default_models' | 'web' | 'providers'>

/** The picker entry that opens a free-text model id (custom endpoints, ids not in the registry). */
const CUSTOM_MODEL = '__cc_custom_model__'

/** Old servers only send per-provider id suggestions; shape them as registry rows. */
function registryRowsFromSuggestions(ids: string[], provider: ProviderId): ModelRow[] {
  const engine: ModelRow['engine'] =
    provider === 'xai' ? 'grok' : provider === 'openai' ? 'codex' : provider === 'gemini' ? 'antigravity' : 'claude'
  return ids.map((id, i) => ({ id, label: id, engine, enabled: true, is_default: false, is_planner: false, sort_order: i }))
}

function sameSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const s = new Set(a)
  return b.every(x => s.has(x))
}

export function BotSettingsPanel({
  agent,
  meta,
  isAdmin,
  onSaved,
  onClose,
  fill = false,
  initialTab = 'model',
}: {
  agent: ChatAgentInfo
  meta: Meta
  isAdmin: boolean
  onSaved: (agent: ChatAgentInfo) => void
  onClose: () => void
  /** Grow to the whole pane (a phone, where the chat steps aside; obj 901203). */
  fill?: boolean
  /** The tab shown first. The chat opens the drawer on Profile. */
  initialTab?: BotSettingsTab
}) {
  const catalog: ToolCatalogEntry[] = meta.tool_catalog ?? []
  const fileDefaults = agent.file_defaults ?? { provider: agent.provider, model: agent.model, tools: agent.tools }
  const cfg = agent.config ?? null

  const [provider, setProvider] = useState<ProviderId | ''>(cfg?.provider ?? '')
  const [model, setModel] = useState<string>(cfg?.model ?? '')
  const [allTools, setAllTools] = useState<boolean>(agent.all_tools ?? false)
  const [tools, setTools] = useState<string[]>(() => {
    const base = cfg?.tools ?? fileDefaults.tools
    return base.filter(t => catalog.some(c => c.name === t))
  })
  const [saving, setSaving] = useState(false)
  // obj 900797: a grant/revoke can change where High Agency may wake (or switch
  // it off), so the High Agency section re-reads after one. obj 900914: it
  // re-reads IN PLACE (it used to be remounted via `key`, which threw away the
  // admin's unsaved High Agency edits and reset the form to the cached setting).
  const [accessVersion, setAccessVersion] = useState(0)
  // High Agency's inline "Grant access to <ws> and save" → Workspace access re-reads.
  const [grantVersion, setGrantVersion] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const panelRef = useRef<HTMLElement>(null)
  const isDevBot = agent.slug.toLowerCase() === DEV_OPS_BOT_SLUG
  const sections = BOT_SETTINGS_TABS.filter(t => (!t.devOnly || isDevBot) && (!t.multiplayerOnly || !!agent.access))
  const advancedSections = sections.filter(t => t.advanced)
  // The top row: the everyday sections, then ONE Advanced tab for the rest.
  const tabItems: TabItem[] = [
    ...sections.filter(t => !t.advanced && !t.under).map(t => ({ key: t.key as string, label: t.label })),
    ...(advancedSections.length ? [{ key: ADVANCED_TAB, label: 'Advanced' }] : []),
  ]
  /** A section with no tab of its own opens the tab it sits in. */
  const tabOf = (key: BotSettingsTab): BotSettingsTab => sections.find(t => t.key === key)?.under ?? key
  const [tab, setTab] = useState<BotSettingsTab>(() => tabOf(initialTab))
  const activeTab: BotSettingsTab = sections.some(t => t.key === tab && !t.under) ? tab : 'model'
  const inAdvanced = advancedSections.some(t => t.key === activeTab)
  // Profile and What it can reach load from the server, so they mount on the
  // first visit and then stay mounted like every other section.
  const [visited, setVisited] = useState<Set<BotSettingsTab>>(() => new Set([tabOf(initialTab)]))
  useEffect(() => {
    setVisited(cur => (cur.has(activeTab) ? cur : new Set(cur).add(activeTab)))
  }, [activeTab])
  // A profile save or an access change elsewhere re-reads the reach summary.
  const [profileVersion, setProfileVersion] = useState(0)
  // The level is worked out from the other sections' switches, so it is re-read on every visit.
  const [autonomyVisits, setAutonomyVisits] = useState(0)
  /** Scroll THIS panel so a section inside a tab sits just under the sticky tab row. */
  const scrollToSection = (key: BotSettingsTab) => {
    const panel = panelRef.current
    const el = document.getElementById(`bot-settings-section-${key}-${agent.slug}`)
    if (!panel || !el) return
    const tabsRow = panel.querySelector('[role="tablist"]')?.getBoundingClientRect().height ?? 0
    const top = panel.scrollTop + el.getBoundingClientRect().top - panel.getBoundingClientRect().top - tabsRow - 8
    panel.scrollTo?.({ top: Math.max(0, top) })
  }
  // A link straight to a section inside a tab (e.g. ?section=high-agency) lands on it, once, when it mounts.
  const scrollOnMount = useRef<BotSettingsTab | null>(tabOf(initialTab) !== initialTab ? initialTab : null)
  const sectionMounted = (key: BotSettingsTab) => (el: HTMLElement | null) => {
    if (el && scrollOnMount.current === key) {
      scrollOnMount.current = null
      requestAnimationFrame(() => scrollToSection(key))
    }
  }
  const chooseTab = (key: string) => {
    const target = key === ADVANCED_TAB ? advancedSections[0].key : tabOf(key as BotSettingsTab)
    if (target === 'autonomy') setAutonomyVisits(v => v + 1)
    setTab(target)
    // A new tab starts at its top, under the (sticky) tab row. Only THIS panel
    // scrolls — never scrollIntoView, which also moves the page shell.
    panelRef.current?.scrollTo?.({ top: 0 })
    if (target !== key) requestAnimationFrame(() => scrollToSection(key as BotSettingsTab))
  }
  /** One tab's content. Always mounted; hidden unless selected (see the note above). */
  const pane = (key: BotSettingsTab, children: ReactNode) =>
    sections.some(t => t.key === key) ? (
      <div
        key={key}
        role="tabpanel"
        id={`bot-settings-${key}-${agent.slug}`}
        aria-label={sections.find(t => t.key === key)!.label}
        data-testid={`bot-settings-tab-${key}`}
        hidden={activeTab !== key}
        // The sections' own top rule doubled the tab row's line.
        className={cn(activeTab === key ? 'flex flex-col gap-4' : 'hidden', '[&>section]:border-t-0 [&>section]:pt-0')}
      >
        {children}
      </div>
    ) : null

  // The provider a turn would use if saved now: the picked one, else the one
  // answering today (the file's, the install default, or automatic).
  const effectiveProvider: ProviderId = provider || fileDefaults.provider || agent.answered_by.id
  // obj 900863: every bot offers the SAME list — the install's enabled model
  // registry, the rows Settings → Models and the card modal use — in the same
  // dropdown. The old free-text field + datalist was filtered by the browser
  // against whatever was already typed, so a bot with a saved model (e.g.
  // "claude-opus-5") only ever showed the Opus ids, while a bot with an empty
  // field showed everything. A server without `models` falls back to its
  // per-provider suggestions.
  const models: ModelRow[] = useMemo(
    () => meta.models ?? registryRowsFromSuggestions(meta.model_suggestions?.[effectiveProvider] ?? [], effectiveProvider),
    [meta.models, meta.model_suggestions, effectiveProvider],
  )
  const providerOptions = useMemo(
    () => chatProviderOptions(meta.providers, meta.models, provider, fileDefaults.provider),
    [meta.providers, meta.models, provider, fileDefaults.provider],
  )
  const fileModelRow = fileDefaults.model ? models.find(m => m.id === fileDefaults.model) : undefined
  const fileModelCompatible = !fileModelRow || modelMatchesProvider(fileModelRow.engine, effectiveProvider)
  const modelFallback = (fileModelCompatible ? fileDefaults.model : '') || meta.default_models?.[effectiveProvider] || ''
  const [customModel, setCustomModel] = useState(false)
  const fallbackRow = models.find(m => m.id === modelFallback)
  const defaultLabel = modelFallback
    ? `Default — ${fallbackRow ? modelOptionLabel(fallbackRow) : modelFallback}`
    : 'Default (install default)'
  const pickModel = (v: string) => {
    setSaved(false)
    if (v === CUSTOM_MODEL) { setCustomModel(true); return }
    setCustomModel(false)
    setModel(v)
    // The full list spans providers: picking an xAI or Gemini model on a Claude
    // bot switches the provider too, so the saved pair can actually run.
    const row = models.find(m => m.id === v)
    const next = row ? providerForModel(row.engine, effectiveProvider) : null
    if (next) setProvider(next)
  }
  const pickProvider = (v: string) => {
    const next = v as ProviderId | ''
    setProvider(next)
    setSaved(false)
    if (next && model) {
      const row = models.find(m => m.id === model)
      if (row && !modelMatchesProvider(row.engine, next)) {
        setModel('')
        setCustomModel(false)
      }
    }
  }

  const byGroup = useMemo(() => {
    const m = new Map<ToolGroup, ToolCatalogEntry[]>()
    for (const t of catalog) m.set(t.group, [...(m.get(t.group) ?? []), t])
    return GROUP_ORDER.filter(g => m.has(g)).map(g => ({ group: g, tools: m.get(g)! }))
  }, [catalog])

  const webPicked = allTools || tools.includes('web_search')
  const webMissing = webPicked && meta.web && !meta.web.available

  const toggle = (name: string) => {
    setSaved(false)
    setTools(cur => (cur.includes(name) ? cur.filter(t => t !== name) : [...cur, name]))
  }

  // obj 900914: this Save covers ONLY model, provider and tools. Track what it
  // would change, so the section says when it has unsaved edits.
  const snapshot = (p: string, m: string, all: boolean, t: string[]) => JSON.stringify([p, m.trim(), all, [...t].sort()])
  const [baseline, setBaseline] = useState(() => snapshot(provider, model, allTools, tools))
  const modelToolsDirty = isAdmin && snapshot(provider, model, allTools, tools) !== baseline

  const save = async () => {
    setSaving(true)
    setError(null)
    setSaved(false)
    // A file that says `tools: [all]` would win back over a null override, so
    // switching "All tools" off for such a bot must always send the explicit list.
    const fileAll = fileDefaults.tools.some(t => t === 'all' || t === '*')
    const body: BotConfigPatch = {
      provider: provider || null,
      model: model.trim() || null,
      all_tools: allTools,
      // Same as the file → no override, so a later file change still applies.
      tools: !fileAll && sameSet(tools, fileDefaults.tools.filter(t => catalog.some(c => c.name === t))) ? null : tools,
    }
    try {
      const r = await api.put<{ agent: ChatAgentInfo }>(`/agent-chat/agents/${encodeURIComponent(agent.slug)}/config`, body)
      onSaved(r.agent)
      setBaseline(snapshot(provider, model, allTools, tools))
      setSaved(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save these settings')
    } finally {
      setSaving(false)
    }
  }

  const reset = async () => {
    setSaving(true)
    setError(null)
    setSaved(false)
    try {
      const r = await api.del<{ agent: ChatAgentInfo }>(`/agent-chat/agents/${encodeURIComponent(agent.slug)}/config`)
      setProvider('')
      setModel('')
      setCustomModel(false)
      setAllTools(r.agent.all_tools ?? false)
      const fileTools = r.agent.tools.filter(t => catalog.some(c => c.name === t))
      setTools(fileTools)
      setBaseline(snapshot('', '', r.agent.all_tools ?? false, fileTools))
      onSaved(r.agent)
      setSaved(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not reset this agent')
    } finally {
      setSaving(false)
    }
  }

  const inputCls =
    'min-h-[40px] w-full rounded-md border border-line bg-surface-0 px-2 text-sm text-fg-0 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/30 disabled:opacity-60'
  const enabledNames = new Set(agent.effective_tools ?? agent.tools)

  return (
    /* The panel is its own scroll area inside the conversation column (obj 900864).
       It used to be an unshrinkable flex child ~2000px tall in a ~850px pane: the
       bottom (Save, High Agency) was clipped, and its absolutely positioned
       visually-hidden inputs/labels had no positioned ancestor, so they stretched
       the DOCUMENT; a wheel over the panel then scrolled the whole app off-screen
       and left a band of bare page background (black in dark mode). `min-h-0` +
       `overflow-y-auto` let it shrink to the pane and scroll; `relative` keeps
       those hidden controls inside it; `overscroll-contain` stops the scroll
       chaining to the page. */
    <section
      ref={panelRef}
      aria-label={`Settings for ${agent.name}`}
      data-testid="bot-settings-panel"
      className={cn('relative min-h-0 shrink overflow-y-auto overscroll-contain border-b border-line bg-surface-1 px-3 py-3 sm:px-6', fill && 'flex-1 border-b-0')}
    >
      <div className="mx-auto flex max-w-[760px] flex-col gap-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="font-display text-base font-semibold text-fg-0">Agent settings</h3>
          {/* A real, visible button (Operator's 2026-11-12 walkthrough: the old ghost
              "Done" read as plain text on this surface, so he closed the panel
              with the header Settings toggle instead). Secondary, not primary,
              so it never competes with Save below; the `!` overrides are needed
              because cn() does not de-dupe the secondary variant's own fill/border/text. */}
          <Button
            variant="secondary"
            size="sm"
            onClick={onClose}
            aria-label={`Done: close settings for ${agent.name}`}
            className="min-h-[44px] min-w-[72px] font-medium sm:min-h-0 !border-line-strong !bg-surface-2 !text-fg-0 hover:!bg-surface-3"
          >
            Done
          </Button>
        </div>

        {/* Sticky so the tabs stay in reach on a long tab (the tool list). */}
        <div className="sticky top-0 z-10 -mx-3 -mt-2 bg-surface-1 px-3 sm:-mx-6 sm:px-6">
          <Tabs items={tabItems} value={inAdvanced ? ADVANCED_TAB : activeTab} onChange={chooseTab} label={`${agent.name} settings`} />
        </div>

        {inAdvanced && (
          <div role="group" aria-label="Advanced settings" data-testid="bot-settings-advanced" className="flex flex-col gap-2">
            <p className="text-xs leading-relaxed text-fg-2">Settings most agents never need to change. Each one works exactly as before.</p>
            <div className="flex flex-wrap gap-2">
              {advancedSections.map(t => (
                <Button
                  key={t.key}
                  variant={activeTab === t.key ? 'primary' : 'secondary'}
                  size="sm"
                  aria-pressed={activeTab === t.key}
                  className="min-h-[44px] sm:min-h-0"
                  onClick={() => chooseTab(t.key)}
                >
                  {t.label}
                </Button>
              ))}
            </div>
          </div>
        )}

        {pane('profile', visited.has('profile') && (
          isAdmin ? (
            <>
              <div>
                <h4 id={`bot-profile-title-${agent.slug}`} className="font-display text-sm font-semibold text-fg-0">Profile and instructions</h4>
                <p className="mt-0.5 text-xs leading-relaxed text-fg-2">Who this agent is and how it should work. Saving writes its agent file for you.</p>
              </div>
              <AgentForm
                mode="edit"
                slug={agent.slug}
                onSaved={() => {
                  setProfileVersion(v => v + 1)
                  setGrantVersion(v => v + 1)
                  // Pick up the new name, avatar and instructions.
                  void api.get<{ agents: ChatAgentInfo[] }>('/agent-chat/agents')
                    .then(r => { const next = r.agents?.find(a => a.slug === agent.slug); if (next) onSaved(next) })
                    .catch(() => {})
                }}
                onOpenWorkspaceAccess={() => chooseTab('workspaces')}
              />
            </>
          ) : (
            <div data-testid="bot-profile-readonly" className="flex flex-col gap-2">
              <h4 className="font-display text-sm font-semibold text-fg-0">Profile and instructions</h4>
              <p className="text-sm text-fg-0">{agent.name}</p>
              {agent.description && <p className="text-sm leading-relaxed text-fg-1">{agent.description}</p>}
              <p className="text-xs text-fg-2">Only an admin can change an agent's profile and instructions.</p>
            </div>
          )
        ))}

        {pane('reach', visited.has('reach') && (
          <AgentReachPanel
            slug={agent.slug}
            agentName={agent.name}
            version={accessVersion + grantVersion + profileVersion}
            onOpenTab={t => { if (isBotSettingsTab(t)) chooseTab(t) }}
          />
        ))}

        {pane('model', <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 id={`bot-model-tools-title-${agent.slug}`} className="font-display text-sm font-semibold text-fg-0">Model and tools</h4>
          {modelToolsDirty && (
            <span className="rounded-full bg-warning/10 px-2 py-0.5 text-xs text-warning">Unsaved changes</span>
          )}
        </div>

        {!isAdmin && (
          <p className="text-xs text-fg-2">Only an admin can change an agent&apos;s model or tools.</p>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor={`bot-model-${agent.slug}`} className="mb-1 block text-xs font-medium text-fg-1">Default model</label>
            <ModelPicker
              id={`bot-model-${agent.slug}`}
              models={models}
              value={customModel ? CUSTOM_MODEL : model}
              disabled={!isAdmin || saving}
              leading={[{ value: '', label: defaultLabel }]}
              trailing={[{ value: CUSTOM_MODEL, label: 'Other model id…' }]}
              onChange={pickModel}
            />
            {customModel && (
              <input
                id={`bot-model-custom-${agent.slug}`}
                aria-label="Model id"
                value={model}
                disabled={!isAdmin || saving}
                placeholder="Model id, e.g. a custom endpoint's model"
                onChange={e => { setModel(e.target.value); setSaved(false) }}
                className={cn(inputCls, 'mt-2')}
              />
            )}
            <p className="mt-1 text-xs text-fg-2">
              Answers now with <span className="text-fg-1">{PROVIDER_LABELS[agent.answered_by.id]}{agent.answered_by.model ? ` · ${agent.answered_by.model}` : ''}</span>. Leave empty for the default.
            </p>
          </div>
          <div>
            <label htmlFor={`bot-provider-${agent.slug}`} className="mb-1 block text-xs font-medium text-fg-1">AI provider</label>
            <Select className="w-full"
              id={`bot-provider-${agent.slug}`}
              value={provider}
              disabled={!isAdmin || saving}
              onChange={pickProvider}
            >
              <option value="">{fileDefaults.provider ? `${PROVIDER_LABELS[fileDefaults.provider]} (from the agent file)` : 'Automatic (install default)'}</option>
              {providerOptions.map(p => (
                <option key={p.id} value={p.id}>
                  {PROVIDER_LABELS[p.id]}{p.known && !p.connected ? ' — not set up' : ''}
                </option>
              ))}
            </Select>
          </div>
        </div>

        <fieldset className="flex flex-col gap-2" disabled={!isAdmin || saving}>
          <legend className="mb-1 text-xs font-medium text-fg-1">Tools</legend>
          <label className="flex items-start gap-2 rounded-md border border-line bg-surface-0 px-3 py-2">
            <input
              type="checkbox"
              checked={allTools}
              onChange={e => { setAllTools(e.target.checked); setSaved(false) }}
              className="mt-0.5"
              aria-describedby={`bot-all-tools-help-${agent.slug}`}
            />
            <span>
              <span className="block text-sm font-medium text-fg-0">All tools</span>
              <span id={`bot-all-tools-help-${agent.slug}`} className="block text-xs text-fg-2">
                Every tool below, plus any added later. Email and calendar stay draft-only. Secrets must be ticked on their own.
              </span>
            </span>
          </label>
          {byGroup.map(({ group, tools: entries }) => (
            <div key={group}>
              <p className="mb-1 text-xs font-semibold uppercase tracking-eyebrow text-fg-2">{GROUP_LABELS[group]}</p>
              <div className="grid gap-1 sm:grid-cols-2">
                {entries.map(t => {
                  // obj 900749: an explicit-only tool (secret use) is never implied by "All tools".
                  const implied = allTools && !t.explicit_only
                  const checked = implied || (isAdmin ? tools.includes(t.name) : enabledNames.has(t.name))
                  return (
                    <label key={t.name} className={cn('flex items-start gap-2 rounded-md px-2 py-1.5', implied && 'opacity-70')}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={implied}
                        onChange={() => toggle(t.name)}
                        className="mt-0.5"
                        aria-label={t.label}
                      />
                      <span>
                        <span className="block text-sm text-fg-0">{t.label}</span>
                        <span className="block text-xs text-fg-2">{t.description}</span>
                      </span>
                    </label>
                  )
                })}
              </div>
            </div>
          ))}
        </fieldset>

        {webMissing && (
          <Alert tone="amber">
            Web search is not set up on this install yet. Add one search key in Settings → Secrets (TAVILY_API_KEY, BRAVE_SEARCH_API_KEY, FIRECRAWL_API_KEY, EXA_API_KEY or SERPER_API_KEY). Reading a page by its URL works without one.
          </Alert>
        )}
        {error && <Alert tone="alarm">{error}</Alert>}

        {isAdmin && (
          <div className="flex flex-wrap items-center gap-2">
            {/* obj 900914: each section has its own, labelled Save. This one sends
                model, provider and tools only (PUT …/config) — never High
                Agency, workspace access or approvals. */}
            <Button variant="primary" size="sm" loading={saving} onClick={() => void save()}>Save model and tools</Button>
            <Button variant="ghost" size="sm" disabled={saving || !cfg} onClick={() => void reset()}>Reset model and tools to file</Button>
            {saved && (
              <span role="status" className="text-xs text-fg-2">
                Saved model and tools. Workspace access, approvals and High Agency are saved in their own sections and did not change.
              </span>
            )}
            {cfg?.updated_by && !saved && (
              <span className="text-xs text-fg-2">Changed by {cfg.updated_by}</span>
            )}
          </div>
        )}

        </>)}

        {/* obj 902855: one ladder over Scheduled wakes, Full access, Full Auto and Approve on my behalf. */}
        {/* obj 904181: High Agency (scheduled wake-ups) sits here, under the level picker. It stays
            mounted from the start like before, so unsaved edits survive a look at another tab. */}
        {pane('autonomy', (
          <>
            {visited.has('autonomy') ? (
              <AutonomySection
                agent={agent}
                isAdmin={isAdmin}
                version={autonomyVisits}
                onChanged={() => { setAccessVersion(v => v + 1); setProfileVersion(v => v + 1) }}
                onOpenTab={t => { if (isBotSettingsTab(t)) chooseTab(t) }}
              />
            ) : null}
            <div ref={sectionMounted('high-agency')} id={`bot-settings-section-high-agency-${agent.slug}`} data-testid="bot-settings-section-high-agency">
              <HighAgencySection
                agent={agent}
                isAdmin={isAdmin}
                accessVersion={accessVersion}
                onAccessChanged={() => setGrantVersion(v => v + 1)}
                onSaved={() => setAutonomyVisits(v => v + 1)}
              />
            </div>
          </>
        ))}

        {pane('workspaces', <WorkspaceAccessSection agent={agent} isAdmin={isAdmin} version={grantVersion} onChanged={() => setAccessVersion(v => v + 1)} />)}

        {/* obj 900972: per-workspace Full access. Re-reads when the workspace list changes on either side. */}
        {pane('full-access', (
          <FullAccessSection
            agent={agent}
            isAdmin={isAdmin}
            version={accessVersion + grantVersion}
            onChanged={summary => onSaved({ ...agent, full_access: summary })}
          />
        ))}

        {/* obj 902858: the one secret access table, narrowed to this agent (it replaced the drawer's own editor). */}
        {pane('secrets', visited.has('secrets') ? (
          <AgentSecretAccessPane agent={agent} isAdmin={isAdmin} version={accessVersion + grantVersion} onChanged={() => setProfileVersion(v => v + 1)} />
        ) : null)}

        {pane('sharing', visited.has('sharing') ? <AgentSharingSection agent={agent} /> : null)}

        {pane('identity', visited.has('identity') ? <AgentIdentitySection agent={agent} /> : null)}

        {pane('activity', visited.has('activity') ? <AgentActivitySection agent={agent} /> : null)}

        {pane('delegation', <DelegationSection agent={agent} isAdmin={isAdmin} />)}

        {pane('card-wakes', <CardWakesSection agent={agent} isAdmin={isAdmin} />)}

        {pane('long-replies', <LongRepliesSection agent={agent} isAdmin={isAdmin} />)}

        {pane('dev-ops', <DevOpsSection agent={agent} isAdmin={isAdmin} />)}

        {pane('repo-rights', <RepoRightsSection agent={agent} isAdmin={isAdmin} />)}
      </div>
    </section>
  )
}
