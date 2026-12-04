import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { ChevronDown, LayoutGrid, MessageSquare, MessageSquareText, Monitor, ShieldCheck, TerminalSquare } from 'lucide-react'
import { isLiveSession, type SessionKind, type SessionRow, type SessionState } from '@operationkit/shared'
import { cn } from '../ui'
import { useWorkspaces } from '../../hooks/useWorkspaces'
import { ago } from '../agent-chat/BotLiveStatus'
import { useRunningWork } from './useRunningWork'
import { SessionCommandPanel } from './SessionCommandPanel'

/* Running work (obj 901867): a standing section in the Bots sidebar that lists
   the person's sessions in ONE workspace — card workers, AI reviews, their own
   bot chats, and any terminal / other-machine session the install knows about.

   A row opens the session's EXISTING page (the card at /o/<id>, the chat at
   /chat/<slug>). Its "Talk" button opens a small panel under the row to send a
   message into that session and read the reply there (obj 901868,
   SessionCommandPanel). The server decides who may: the session's owner or an
   install admin, in this same workspace only.

   One workspace at a time, always. With a single workspace selected in the top
   bar that is the one shown; with "All" (or several) the section asks which
   one, so a list never mixes two workspaces. The server enforces the same wall
   (GET /api/sessions refuses a workspace the person is not in).

   Token-only colours, like the rest of the sidebar. */

const COLLAPSE_KEY = 'cc-running-work-collapsed'
const PICK_KEY = 'cc-running-work-workspace'

const DOT: Record<SessionState, string> = {
  running: 'bg-status-working',
  waiting: 'bg-status-human',
  starting: 'bg-accent/50',
  stale: 'bg-warning',
  idle: 'bg-fg-3/60',
}

const KIND_ICON: Record<SessionKind, typeof LayoutGrid> = {
  card: LayoutGrid,
  review: ShieldCheck,
  bot_chat: MessageSquare,
  external: Monitor,
}

const KIND_LABEL: Record<SessionKind, string> = {
  card: 'Card',
  review: 'AI review',
  bot_chat: 'Bot chat',
  external: 'Other machine',
}

function readFlag(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeFlag(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* private mode: the choice just is not remembered */
  }
}

function SessionLine({ row, workspace, open, onToggle }: { row: SessionRow; workspace: string; open: boolean; onToggle: () => void }) {
  const Icon = row.kind === 'external' && row.where.kind === 'tui' ? TerminalSquare : KIND_ICON[row.kind]
  const meta = [row.card_id != null ? `#${row.card_id}` : null, row.state_label, row.where.label, row.last_activity_at ? ago(row.last_activity_at) : null]
    .filter(Boolean)
    .join(' · ')
  const body = (
    <>
      <span className="relative mt-1 flex h-4 w-4 shrink-0 items-center justify-center text-fg-2" aria-hidden="true">
        <Icon className="h-4 w-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm text-fg-0">{row.title}</span>
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            data-testid="session-state-dot"
            data-state={row.state}
            className={cn('inline-block h-1.5 w-1.5 shrink-0 rounded-full', DOT[row.state])}
            aria-hidden="true"
          />
          <span className="min-w-0 truncate text-xs tabular-nums text-fg-2">{meta}</span>
        </span>
      </span>
    </>
  )
  const label = `${KIND_LABEL[row.kind]}: ${row.title} — ${row.state_label}, ${row.where.label}`
  const panelId = `session-talk-${row.key.replace(/[^a-z0-9]/gi, '-')}`
  return (
    <li data-session-key={row.key} data-kind={row.kind} data-state={row.state}>
      <div className="flex items-start">
        {row.href ? (
          <Link
            to={row.href}
            aria-label={label}
            className="flex min-h-[44px] min-w-0 flex-1 items-start gap-2.5 rounded-md px-3 py-1.5 transition-colors duration-fast hover:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 sm:min-h-[40px]"
          >
            {body}
          </Link>
        ) : (
          <div aria-label={label} className="flex min-h-[44px] min-w-0 flex-1 items-start gap-2.5 px-3 py-1.5 sm:min-h-[40px]">
            {body}
          </div>
        )}
        <button
          type="button"
          data-testid="session-talk"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={`Talk to ${row.title}`}
          title="Talk to this session"
          onClick={onToggle}
          className={cn(
            'mr-1 mt-0.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-fg-2 transition-colors duration-fast hover:bg-surface-3 hover:text-fg-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 sm:h-9 sm:w-9',
            open && 'bg-surface-3 text-fg-0',
          )}
        >
          <MessageSquareText className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      {open && (
        <div id={panelId}>
          <SessionCommandPanel workspace={workspace} sessionKey={row.key} title={row.title} />
        </div>
      )}
    </li>
  )
}

/**
 * `workspace` is the top bar's selection: one slug, or 'all' when several (or
 * all) are selected — then the section shows a picker instead of mixing them.
 */
export function RunningWorkSection({ workspace }: { workspace: string }) {
  const { workspaces, labelOf } = useWorkspaces()
  const choices = useMemo(() => workspaces.filter(w => !w.archived).map(w => w.slug), [workspaces])
  const [picked, setPicked] = useState<string | null>(() => readFlag(PICK_KEY))
  const single = workspace && workspace !== 'all' ? workspace : null
  // With "All" selected: the remembered pick when it is still one of yours, else your first workspace.
  const effective = single ?? (picked && choices.includes(picked) ? picked : (choices[0] ?? null))
  const [collapsed, setCollapsed] = useState(() => readFlag(COLLAPSE_KEY) === '1')
  const { data, failed } = useRunningWork(effective)
  // One talk panel open at a time; it closes when the workspace changes.
  const [talking, setTalking] = useState<string | null>(null)
  useEffect(() => setTalking(null), [effective])

  useEffect(() => {
    writeFlag(COLLAPSE_KEY, collapsed ? '1' : '0')
  }, [collapsed])

  const rows = data && data.workspace === effective ? data.sessions : []
  const internal = rows.filter(r => r.kind !== 'external')
  const external = rows.filter(r => r.kind === 'external')
  const live = rows.filter(isLiveSession).length
  const listId = 'running-work-list'

  return (
    <section aria-label="Running work" data-testid="running-work" className="shrink-0 border-t border-line-soft px-1 py-2">
      <div className="flex items-center gap-1 px-2">
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-controls={listId}
          onClick={() => setCollapsed(c => !c)}
          className="flex min-h-[32px] min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 text-left text-xs font-medium text-fg-2 hover:text-fg-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
        >
          <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 transition-transform duration-fast', collapsed && '-rotate-90')} aria-hidden="true" />
          <span>Running work</span>
          {data && (
            <span data-testid="running-work-count" className="font-mono tabular-nums text-fg-3">
              {`${live} running`}
            </span>
          )}
        </button>
        {!single && choices.length > 1 && (
          <select
            aria-label="Workspace for running work"
            value={effective ?? ''}
            onChange={e => {
              setPicked(e.target.value)
              writeFlag(PICK_KEY, e.target.value)
            }}
            className="h-7 max-w-[45%] truncate rounded-md border border-line bg-surface-2 px-1.5 text-xs text-fg-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
          >
            {choices.map(slug => (
              <option key={slug} value={slug}>
                {labelOf(slug)}
              </option>
            ))}
          </select>
        )}
        {(single || choices.length === 1) && effective && (
          <span className="max-w-[45%] truncate text-xs text-fg-3" title="Workspace">
            {labelOf(effective)}
          </span>
        )}
      </div>

      {!collapsed && (
        <div id={listId} className={cn('mt-1 overflow-y-auto', talking ? 'max-h-[60vh]' : 'max-h-[22vh] md:max-h-[34vh]')}>
          {!effective ? (
            <p className="px-3 py-1 text-xs text-fg-2">You are not in a workspace yet.</p>
          ) : !data ? (
            <p className="px-3 py-1 text-xs text-fg-2">{failed ? 'Running work did not load. It tries again shortly.' : 'Loading…'}</p>
          ) : (
            <>
              {internal.length > 0 ? (
                <ul className="space-y-px" aria-label={`Sessions in ${labelOf(effective)}`}>
                  {internal.map(r => (
                    <SessionLine key={r.key} row={r} workspace={effective} open={talking === r.key} onToggle={() => setTalking(t => (t === r.key ? null : r.key))} />
                  ))}
                </ul>
              ) : (
                <p className="px-3 py-1 text-xs text-fg-2">Nothing is running in {labelOf(effective)} right now.</p>
              )}
              <h3 className="mt-2 px-3 text-xs font-semibold uppercase tracking-eyebrow text-fg-3">Other machines and terminals</h3>
              {external.length > 0 ? (
                <ul className="space-y-px" aria-label="Other machines and terminals">
                  {external.map(r => (
                    <SessionLine key={r.key} row={r} workspace={effective} open={talking === r.key} onToggle={() => setTalking(t => (t === r.key ? null : r.key))} />
                  ))}
                </ul>
              ) : (
                <p data-testid="running-work-external-empty" className="px-3 py-1 text-xs text-fg-2">
                  {data.external.note}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </section>
  )
}
