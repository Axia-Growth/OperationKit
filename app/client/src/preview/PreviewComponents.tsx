import { useState, type CSSProperties, type ReactNode } from 'react'
import { deriveAccent } from '@operationkit/shared'
import {
  Avatar,
  BoardCard,
  BottomTabs,
  Button,
  CALM_ICON_NAMES,
  CalmIcon,
  CardDrawer,
  CardDrawerPanel,
  ChatMessage,
  Composer,
  ConfirmPanel,
  DecisionCard,
  DecisionDialog,
  DecisionItem,
  EmptyState,
  IconButton,
  Input,
  Logo,
  LoopFeedItem,
  NavItem,
  SegmentedControl,
  Sidebar,
  SidebarFooter,
  StatusChip,
  TableHeaderRow,
  TableRow,
  Tabs,
  Timeline,
  TimelineRow,
  Toast,
  TopBar,
  cn,
  useConfirm,
  type ButtonVariant,
  type ChipTone,
  type ComposerFile,
  type DecisionOption,
  type NavEntry,
} from '../components/ui'
import { BUTTON_FORCED_STATE, FORCED_FOCUS } from '../components/ui/Button'
import { brandTokenVars, DEFAULT_BRANDING } from '../hooks/useBranding'

/* ─────────────────────────────────────────────────────────
   /preview/components (obj 902310) — every Calm shared component from
   Figma page 11, drawn in light, dark, and the Clay alternate brand
   (light and dark). Each copy is a `.theme-scope-*` subtree (index.css), so the page
   shows the themes side by side whatever theme the app itself is in, and
   the Clay copy swaps only the accent (`.brand-scope` + the accent tokens
   inline), the way an install re-brands. Nothing here calls the server:
   the words are sample copy from the design, not anyone's data.

   Hover / press / focus are pointer states; the "States" rows draw them
   with BUTTON_FORCED_STATE / FORCED_FOCUS so they can be compared at rest.
   ───────────────────────────────────────────────────────── */

type ThemeKey = 'light' | 'dark' | 'clay' | 'clay-dark'

const CLAY = { accent: '#C8643F', accentHover: '#B35535', accentPress: '#9A4729', accentTint: '#d977571f', accentText: '#b75939' }

/** The Clay brand as Settings › Branding would publish it (on-solid derived). */
export function clayStyle(): CSSProperties {
  const vars = brandTokenVars({
    ...DEFAULT_BRANDING.tokens,
    accent: CLAY.accent,
    accentHover: CLAY.accentHover,
    accentPress: CLAY.accentPress,
    accentFg: deriveAccent(CLAY.accent).fg,
    accentTint: CLAY.accentTint,
    accentText: CLAY.accentText,
  } as typeof DEFAULT_BRANDING.tokens)
  return vars as CSSProperties
}

const THEMES: Array<{ key: ThemeKey; label: string; scope: string; on: 'light' | 'dark' }> = [
  { key: 'light', label: 'Light', scope: 'theme-scope-light', on: 'light' },
  { key: 'dark', label: 'Dark', scope: 'theme-scope-dark', on: 'dark' },
  { key: 'clay', label: 'Clay brand', scope: 'theme-scope-light brand-scope', on: 'light' },
  { key: 'clay-dark', label: 'Clay brand, dark', scope: 'theme-scope-dark brand-scope', on: 'dark' },
]

const VARIANTS: ButtonVariant[] = ['primary', 'secondary', 'ghost', 'danger', 'destructive']
const TONES: ChipTone[] = ['needs', 'review', 'working', 'ok', 'warn', 'bad', 'neutral']

const NAV: NavEntry[] = [
  { key: 'needs', label: 'Needs you', icon: 'needs-you', count: 3, countTone: 'needs' },
  { key: 'bots', label: 'Bots', icon: 'bots' },
  { key: 'board', label: 'Board', icon: 'board' },
  { key: 'loops', label: 'Goals', icon: 'loops' },
  { key: 'memory', label: 'Memory', icon: 'memory' },
  { key: 'workflows', label: 'Workflows', icon: 'workflows' },
  { key: 'settings', label: 'Settings', icon: 'settings' },
]

const OPTIONS: DecisionOption[] = [
  {
    key: 'A',
    label: 'Raise Pro to $59 for new customers',
    pros: ['About $10 more per new customer; existing plans unchanged'],
    cons: ['Might slow sign-ups a little'],
  },
  { key: 'B', label: 'Keep Pro at $49 for now', pros: ['No risk to sign-ups'], cons: ['Lower margin while costs go up'] },
]

function Block({ title, figma, children }: { title: string; figma: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-t border-line-default pt-5">
      <div className="flex items-baseline gap-2">
        <h3 className="text-heading text-primary">{title}</h3>
        <span className="font-mono text-mono text-secondary">{figma}</span>
      </div>
      {children}
    </section>
  )
}

function Row({ label, children, className }: { label?: string; children: ReactNode; className?: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      {label && <span className="text-caption text-secondary">{label}</span>}
      <div className={cn('flex flex-wrap items-center gap-3', className)}>{children}</div>
    </div>
  )
}

/** One full gallery of every component, painted in one theme. */
function Gallery({ theme }: { theme: (typeof THEMES)[number] }) {
  const [tab, setTab] = useState('chat')
  const [value, setValue] = useState('')
  const [files, setFiles] = useState<ComposerFile[]>([
    { name: 'pricing-v2.pdf', size: 248_000 },
    { name: 'screenshot.png', size: 1_320_000, image: true },
  ])
  const [selected, setSelected] = useState<string | undefined>('A')
  const [note, setNote] = useState('')
  const [decided, setDecided] = useState<string | null>(null)
  const [activeNav, setActiveNav] = useState('needs')
  const [row, setRow] = useState(0)

  return (
    <div className="flex flex-col gap-6">
      <Block title="Logo" figma="31:77">
        <Row>
          <div className="theme-scope-light grid h-16 w-16 place-items-center rounded-lg border border-line-default">
            <Logo layout="mark" on="light" size="md" />
          </div>
          <div className="theme-scope-dark grid h-16 w-16 place-items-center rounded-lg border border-line-default">
            <Logo layout="mark" on="dark" size="md" />
          </div>
          <Logo layout="horizontal" on={theme.on} size="md" />
          <Logo layout="stacked" on={theme.on} size="sm" />
        </Row>
      </Block>

      <Block title="Icons" figma="31:6 – 31:76">
        <div className="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-2">
          {CALM_ICON_NAMES.map((n) => (
            <div key={n} className="flex flex-col items-center gap-1.5 rounded-md border border-line-default py-2.5 text-secondary">
              <CalmIcon name={n} />
              <span className="text-caption">{n}</span>
            </div>
          ))}
        </div>
        <Row label="Stroke follows the text colour">
          <span className="text-primary"><CalmIcon name="check" /></span>
          <span className="text-secondary"><CalmIcon name="check" /></span>
          <span className="text-accent-text"><CalmIcon name="check" /></span>
          <span className="text-sig-needs-text"><CalmIcon name="alert" /></span>
          <span className="text-sig-bad-text"><CalmIcon name="alert" /></span>
        </Row>
      </Block>

      <Block title="Avatar" figma="31:101">
        <Row label="Person">
          {(['xs', 'sm', 'md', 'lg'] as const).map((s) => <Avatar key={s} name="Sam" size={s} />)}
        </Row>
        <Row label="Bot, with status">
          <Avatar name="Product bot" kind="bot" size="md" />
          <Avatar name="General" kind="bot" size="md" status="needs" />
          <Avatar name="Dev bot" kind="bot" size="md" status="working" />
          <Avatar name="Content bot" kind="bot" size="md" status="ok" />
          <Avatar name="Outreach bot" kind="bot" size="md" status="off" />
        </Row>
      </Block>

      <Block title="Status chip" figma="31:110">
        <Row>{TONES.map((t) => <StatusChip key={t} tone={t} />)}</Row>
        <Row label="Small, no dot">{TONES.map((t) => <StatusChip key={t} tone={t} size="sm" dot={false} />)}</Row>
      </Block>

      <Block title="Button" figma="31:132">
        <div className="overflow-x-auto">
          <table className="border-separate border-spacing-x-3 border-spacing-y-2">
            <thead>
              <tr>
                {['', 'Default', 'Hover', 'Press', 'Focus', 'Disabled', 'Loading'].map((h) => (
                  <th key={h} className="text-left text-caption font-medium text-secondary">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {VARIANTS.map((v) => (
                <tr key={v}>
                  <td className="pr-2 text-caption text-secondary">{v}</td>
                  <td><Button variant={v} size="sm">Approve</Button></td>
                  <td><Button variant={v} size="sm" className={BUTTON_FORCED_STATE[v].hover} tabIndex={-1}>Approve</Button></td>
                  <td><Button variant={v} size="sm" className={BUTTON_FORCED_STATE[v].press} tabIndex={-1}>Approve</Button></td>
                  <td><Button variant={v} size="sm" className={FORCED_FOCUS} tabIndex={-1}>Approve</Button></td>
                  <td><Button variant={v} size="sm" disabled>Approve</Button></td>
                  <td><Button variant={v} size="sm" loading>Approve</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Row label="Sizes and icon buttons">
          <Button variant="primary" size="xs">Extra small</Button>
          <Button variant="primary" size="sm" leftIcon={<CalmIcon name="plus" />}>New goal</Button>
          <Button variant="primary">Save branding</Button>
          <IconButton label="More"><CalmIcon name="more" /></IconButton>
          <IconButton label="Add" variant="secondary"><CalmIcon name="plus" /></IconButton>
        </Row>
      </Block>

      <Block title="Input" figma="31:175">
        <div className="grid max-w-xl gap-3 sm:grid-cols-2">
          <Input aria-label="Empty" placeholder="Search notes" leading={<CalmIcon name="search" size="sm" />} />
          <Input aria-label="Filled" defaultValue="Acme" />
          <Input aria-label="Focused" defaultValue="#1084FE" className="border-accent-focus ring-2 ring-accent-focus/25" />
          <Input aria-label="Invalid" defaultValue="not a colour" invalid />
          <Input aria-label="Disabled" defaultValue="Set by the server" disabled />
          <Input aria-label="Small" size="sm" placeholder="Small" />
        </div>
      </Block>

      <Block title="Tab" figma="31:188">
        <Tabs
          label="Bot sections"
          value={tab}
          onChange={setTab}
          items={[
            { key: 'chat', label: 'Chat' },
            { key: 'loops', label: 'Goals', count: 3 },
            { key: 'runs', label: 'Runs' },
            { key: 'setup', label: 'Setup', disabled: true },
          ]}
        />
      </Block>

      <Block title="Nav item, sidebar, top bar, bottom tabs" figma="31:197 · 32:356 · 32:1239 · 32:1282">
        <div className="flex flex-col gap-4 lg:flex-row">
          <div className="h-[460px] overflow-hidden rounded-lg border border-line-default">
            <Sidebar
              brand={<Logo layout="horizontal" on={theme.on} />}
              items={NAV}
              activeKey={activeNav}
              onNavigate={(e, ev) => { ev.preventDefault(); setActiveNav(e.key) }}
              onSearch={() => undefined}
              searchHint="Ctrl K"
              footer={<SidebarFooter avatar={<Avatar name="Sam" size="sm" />} name="Sam" workspace="Acme" />}
            />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-4">
            <div className="w-56 rounded-lg border border-line-default bg-sidebar p-2">
              <NavItem label="Default" icon="board" />
              <NavItem label="Selected" icon="loops" selected />
              <NavItem label="Needs you" icon="needs-you" count={3} countTone="needs" />
              <NavItem label="Focus" icon="memory" className={FORCED_FOCUS} />
              <NavItem label="Disabled" icon="workflows" disabled />
            </div>
            <div className="overflow-hidden rounded-lg border border-line-default">
              <TopBar title="Needs you" actions={<Button size="sm" variant="secondary">View all</Button>} trailing={<Avatar name="Sam" size="sm" />} />
            </div>
            <div className="w-[393px] max-w-full overflow-hidden rounded-lg border border-line-default">
              <BottomTabs
                items={NAV.slice(0, 5).map((n) => (n.key === 'needs' ? n : { ...n, count: undefined }))}
                activeKey={activeNav}
                onNavigate={(e) => setActiveNav(e.key)}
              />
            </div>
          </div>
        </div>
      </Block>

      <Block title="Composer" figma="32:50">
        <div className="grid gap-4 lg:grid-cols-2">
          <Row label="Default (type to turn Send on)" className="block">
            <Composer
              value={value}
              onChange={setValue}
              onSubmit={() => setValue('')}
              placeholder="Tell General what you need…"
              to="To General · it hands your request to the right bot"
              onAddFiles={(fs) => setFiles((cur) => [...cur, ...fs.map((f) => ({ name: f.name, size: f.size, image: f.type.startsWith('image/') }))])}
            />
          </Row>
          <Row label="Attached files" className="block">
            <Composer
              value="Here is the new pricing sheet"
              onChange={() => undefined}
              onSubmit={() => undefined}
              files={files}
              onAddFiles={() => undefined}
              onRemoveFile={(i) => setFiles((cur) => cur.filter((_, j) => j !== i))}
            />
          </Row>
          <Row label="Dragging a file over it" className="block">
            <Composer value="" onChange={() => undefined} onSubmit={() => undefined} placeholder="Message Product bot…" onAddFiles={() => undefined} dragActive />
          </Row>
          <Row label="Running, and disabled" className="block">
            <div className="flex flex-col gap-3">
              <Composer value="" onChange={() => undefined} onSubmit={() => undefined} placeholder="Message Product bot…" running onStop={() => undefined} onAddFiles={() => undefined} />
              <Composer value="" onChange={() => undefined} onSubmit={() => undefined} placeholder="This bot is switched off" disabled onAddFiles={() => undefined} />
            </div>
          </Row>
        </div>
      </Block>

      <Block title="Chat message" figma="32:93 · 32:96 · 32:104">
        <div className="flex max-w-2xl flex-col gap-4">
          <ChatMessage role="system">Goal started · Pricing page refresh · Fri 9:14 AM</ChatMessage>
          <ChatMessage role="user" time="9:15 AM">Raise Pro for new customers and update the pricing page.</ChatMessage>
          <ChatMessage role="bot" name="Product bot" time="9:16 AM" avatar={<Avatar name="Product bot" kind="bot" size="sm" />}>
            On it. I changed the price, updated the page copy and opened PR #998. One decision is waiting for you in Needs you.
          </ChatMessage>
          <ChatMessage role="system" tone="needs" action={<a href="#needs-you" className="font-medium underline">Open</a>}>
            One decision was sent to your Needs you tab: approve the pricing change.
          </ChatMessage>
        </div>
      </Block>

      <Block title="Decision item and decision card" figma="32:127 · 32:111">
        <div className="max-w-2xl rounded-lg border border-line-default">
          <DecisionItem
            question="Approve the pricing change?"
            summary="Raises Pro from $49 to $59 for new customers."
            meta={['Product bot', 'goal: Pricing page refresh', '12 min ago']}
            onReview={() => undefined}
          />
          <DecisionItem
            question="Send the Q4 recap to the client list?"
            summary="Draft is ready. 214 recipients, sends at 9:30 AM."
            meta={['General', 'goal: Q4 recap', '40 min ago']}
            onReview={() => undefined}
          />
        </div>
        <div className="max-w-xl rounded-xl border border-line-default bg-raised shadow-modal">
          <DecisionCard
            question="Approve the pricing change?"
            loop="Pricing page refresh"
            from="Product bot"
            needs="A yes or no on raising the Pro plan from $49 to $59. The bot has finished the page and is waiting to publish."
            options={OPTIONS}
            recommended="A"
            recommendedAction="Raise to $59 for new customers only. Existing customers keep $49 until they renew."
            selected={selected}
            onSelect={setSelected}
            note={note}
            onNoteChange={setNote}
            onDecide={(k) => setDecided(k)}
            onDismiss={() => setDecided(null)}
          />
        </div>
        {decided && <p className="text-caption text-secondary">Chosen in this preview: option {decided}. Nothing was sent.</p>}
      </Block>

      <Block title="Board card" figma="32:167">
        <div className="grid max-w-3xl gap-3 sm:grid-cols-3">
          <BoardCard id={902197} title="Bots do pull request chores themselves" tone="working" owner="Dev bot" ownerAvatar={<Avatar name="Dev bot" kind="bot" size="xs" />} />
          <BoardCard id={902205} title="Approve the pricing change" tone="needs" owner="Product bot" ownerAvatar={<Avatar name="Product bot" kind="bot" size="xs" />} selected />
          <BoardCard id={902170} title="Homepage copy audit" tone="review" owner="Content bot" ownerAvatar={<Avatar name="Content bot" kind="bot" size="xs" />} />
          <BoardCard id={902201} title="Weekly board summary" tone="neutral" owner="General" />
          <BoardCard id={902150} title="Fix mobile composer overflow" tone="ok" owner="Dev bot" muted />
        </div>
      </Block>

      <Block title="Goal feed item" figma="32:240">
        <div className="max-w-2xl rounded-lg border border-line-default">
          <LoopFeedItem title="PR chores, end to end" tone="review" summary="Bots update branches, wait for checks and merge green pull requests without asking you." meta={['Dev bot marked it complete', '3 cards', '9:41 AM']} />
          <LoopFeedItem title="Q4 recap to the client list" tone="needs" summary="Send one clear Q4 recap to all 214 clients." meta={['General', 'waiting on your decision', '40 min ago']} />
          <LoopFeedItem title="Pricing page refresh" tone="working" summary="Raise Pro to $59 for new customers and update the pricing page." meta={['Product bot', '3 cards', 'last: opened PR #998', '12 min ago']} />
          <LoopFeedItem title="Mobile composer fix" tone="ok" summary="Stop the message box overflowing on small phones." meta={['Dev bot', 'closed by you', 'Wed']} />
        </div>
      </Block>

      <Block title="Timeline rows" figma="32:311 · 32:317 · 32:325">
        <Timeline className="max-w-md">
          <TimelineRow kind="card" time="Today · 9:41 AM" cardId={902197}>Moved to Ready for review</TimelineRow>
          <TimelineRow kind="event" time="Today · 9:38 AM">PR #998 merged after checks passed</TimelineRow>
          <TimelineRow kind="decision" time="Today · 8:50 AM" onOpenRef={() => undefined}>Asked: merge without a deploy?</TimelineRow>
          <TimelineRow kind="event" time="Wed · 11:02 AM">Goal started</TimelineRow>
        </Timeline>
      </Block>

      <Block title="Table row" figma="32:333">
        <div role="table" aria-label="Notes" className="max-w-2xl rounded-lg border border-line-default">
          <TableHeaderRow columns="minmax(0,2fr) minmax(0,1fr) 96px" cells={['Note', 'Source', 'Updated']} />
          {[
            ['Pricing decisions', 'Product bot', '2h ago'],
            ['Release checklist', 'Dev bot', 'Yesterday'],
            ['Client tone of voice', 'General', 'Wed'],
          ].map((cells, i) => (
            <TableRow key={cells[0]} columns="minmax(0,2fr) minmax(0,1fr) 96px" cells={cells} selected={row === i} onSelect={() => setRow(i)} />
          ))}
        </div>
      </Block>

      <Block title="Card drawer" figma="32:1453">
        <div className="h-[560px] max-w-[480px] overflow-hidden rounded-lg border border-line-default shadow-drawer">
          <CardDrawerPanel
            title="Bots do pull request chores themselves"
            tone="working"
            meta="Dev bot · #902197 · opened 2d ago"
            goal="Update the branch, wait for checks and merge green pull requests so nobody has to click."
            loop={{ title: 'PR chores, end to end' }}
            onClose={() => undefined}
            activity={
              <Timeline label="Activity">
                <TimelineRow kind="card" time="Today · 9:14 AM" cardId={902197}>Moved to Ready for review</TimelineRow>
                <TimelineRow kind="event" time="Today · 9:14 AM">Product bot updated the pricing copy</TimelineRow>
              </Timeline>
            }
            actions={
              <>
                <Button variant="ghost" size="sm" className="mr-auto">Close</Button>
                <Button variant="secondary" size="sm">Send back</Button>
                <Button variant="primary" size="sm">Mark done</Button>
              </>
            }
          />
        </div>
      </Block>

      <Block title="Confirm modal" figma="32:1509">
        <Row className="items-start">
          <ConfirmPanel title="Close this goal?" message="Closing moves the goal to Done. Its cards stay on the board." confirmLabel="Close goal" />
          <ConfirmPanel title="Delete this note?" message="It is removed for everyone. This cannot be undone." confirmLabel="Delete note" danger />
        </Row>
      </Block>

      <Block title="Empty state" figma="32:1526">
        <div className="max-w-md rounded-lg border border-line-default">
          <EmptyState
            icon={<CalmIcon name="loops" size="lg" />}
            title="No goals yet"
            description="A goal is one thing, small or large, that a bot keeps moving until a person signs it off. Ask a bot for something and it starts one."
            action={<Button variant="primary" size="sm" leftIcon={<CalmIcon name="plus" />}>Start a goal</Button>}
          />
        </div>
      </Block>

      <Block title="Toast" figma="32:1535">
        <Row className="items-start">
          <Toast tone="verify" title="Goal closed" action={<Button variant="ghost" size="xs" className="text-on-inverse hover:bg-transparent hover:text-on-inverse hover:underline">Undo</Button>} onDismiss={() => undefined}>PR chores, end to end moved to Done.</Toast>
          <Toast tone="alarm" title="Could not save" onDismiss={() => undefined}>Check your connection and try again.</Toast>
          <Toast tone="info" title="Saved" />
        </Row>
      </Block>
    </div>
  )
}

/** Real overlays (portaled, so they take the app's own theme). */
function LiveOverlays() {
  const [decisionOpen, setDecisionOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [selected, setSelected] = useState<string | undefined>('A')
  const [note, setNote] = useState('')
  const { confirm, confirmDialog } = useConfirm()
  return (
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="secondary" onClick={() => setDecisionOpen(true)}>Open the decision pop-up</Button>
      <Button size="sm" variant="secondary" onClick={() => setDrawerOpen(true)}>Open the card drawer</Button>
      <Button size="sm" variant="secondary" onClick={() => void confirm({ title: 'Close this goal?', message: 'Closing moves the goal to Done. Its cards stay on the board.', confirmLabel: 'Close goal' })}>
        Open the confirm modal
      </Button>
      <DecisionDialog
        open={decisionOpen}
        onClose={() => setDecisionOpen(false)}
        question="Approve the pricing change?"
        loop="Pricing page refresh"
        from="Product bot"
        needs="A yes or no on raising the Pro plan from $49 to $59."
        options={OPTIONS}
        recommended="A"
        recommendedAction="Raise to $59 for new customers only."
        selected={selected}
        onSelect={setSelected}
        note={note}
        onNoteChange={setNote}
        onDecide={() => setDecisionOpen(false)}
      />
      <CardDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title="Bots do pull request chores themselves"
        tone="working"
        meta="Dev bot · #902197 · opened 2d ago"
        goal="Update the branch, wait for checks and merge green pull requests so nobody has to click."
        loop={{ title: 'PR chores, end to end' }}
        activity={
          <Timeline label="Activity">
            <TimelineRow kind="card" time="Today · 9:14 AM" cardId={902197}>Moved to Ready for review</TimelineRow>
          </Timeline>
        }
      />
      {confirmDialog}
    </div>
  )
}

function initialView(): 'all' | ThemeKey {
  const v = new URLSearchParams(typeof location === 'undefined' ? '' : location.search).get('theme')
  return v === 'light' || v === 'dark' || v === 'clay' || v === 'clay-dark' ? v : 'all'
}

export function PreviewComponents() {
  const [view, setView] = useState<'all' | ThemeKey>(initialView)
  const shown = THEMES.filter((t) => view === 'all' || t.key === view)
  return (
    <div className="h-full overflow-y-auto bg-canvas">
      <div className="mx-auto flex max-w-[1400px] flex-col gap-6 px-4 py-6 sm:px-8">
        <header className="flex flex-col gap-3">
          <h1 className="text-page-title text-primary">Components</h1>
          <p className="max-w-prose text-body text-secondary">
            The shared Calm components, each with its variants and states, in light, dark and the Clay brand. Sample words only; nothing here reads or changes your data.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <SegmentedControl
              label="Theme"
              value={view}
              onChange={(v) => setView(v as 'all' | ThemeKey)}
              items={[
                { key: 'all', label: 'All' },
                { key: 'light', label: 'Light' },
                { key: 'dark', label: 'Dark' },
                { key: 'clay', label: 'Clay' },
                { key: 'clay-dark', label: 'Clay, dark' },
              ]}
            />
            <LiveOverlays />
          </div>
        </header>
        <div className="flex flex-col gap-6">
          {shown.map((t) => (
            <section
              key={t.key}
              data-testid={`components-${t.key}`}
              aria-label={`${t.label} theme`}
              className={cn(t.scope, 'min-w-0 rounded-xl border border-line-default p-5')}
              style={t.key.startsWith('clay') ? clayStyle() : undefined}
            >
              <h2 className="mb-4 text-title text-primary">{t.label}</h2>
              <Gallery theme={t} />
            </section>
          ))}
        </div>
      </div>
    </div>
  )
}
