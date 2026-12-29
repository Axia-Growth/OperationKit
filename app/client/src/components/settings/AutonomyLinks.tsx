/**
 * The three places autonomy is set, linked together (obj 904936).
 *
 * How much an agent does by itself is decided in three places: Full Auto
 * (Settings), the agent's own Autonomy level (the agent's Settings), and the
 * workspace's Queue auto-start (Automations, System). This block is LINKS ONLY:
 * it moves no setting and changes no check. Each of the three places shows it
 * with `current` set to itself, so a person there can reach the other two; the
 * Settings Overview shows all three.
 */
import { Link, useInRouterContext } from 'react-router-dom'
import { AGENTS_ROUTE, QUEUE_AUTOSTART_ROUTE } from '../../lib/routes'
import { cn } from '../ui/cn'

export type AutonomyPlace = 'full-auto' | 'agent' | 'workspace'

export const AUTONOMY_PLACES: ReadonlyArray<{ key: AutonomyPlace; label: string; to: string; where: string; what: string }> = [
  {
    key: 'full-auto',
    label: 'Full Auto',
    to: '/settings/full-auto',
    where: 'Settings, Automation, Full Auto',
    what: 'Stops everyday asks for one bot in one workspace.',
  },
  {
    key: 'agent',
    label: 'Per agent: autonomy level',
    to: AGENTS_ROUTE,
    where: 'Agent setup, open an agent, Settings, Autonomy',
    what: 'One level per agent per workspace: Ask first, Work autonomously or Auto-ship.',
  },
  {
    key: 'workspace',
    label: 'Per workspace: queue auto-start',
    to: QUEUE_AUTOSTART_ROUTE,
    where: 'Automations, System, Queue auto-start',
    what: 'Queued cards in a workspace start by themselves when a slot is free.',
  },
]

const LINK_CLS = 'font-medium text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-focus rounded-sm'

export function AutonomyLinks({
  current,
  className,
}: {
  /** The place this block is shown in: it is left out, and the other two are listed. */
  current?: AutonomyPlace
  className?: string
}) {
  // Some hosts (a drawer or a panel in a test) render outside a router.
  const inRouter = useInRouterContext()
  const places = AUTONOMY_PLACES.filter(p => p.key !== current)
  return (
    <nav
      aria-label={current ? 'Other autonomy settings' : 'Autonomy settings'}
      data-testid="autonomy-links"
      className={cn('rounded-md border border-line bg-surface-1 p-3', className)}
    >
      <p className="text-xs font-medium text-fg-1">
        {current ? 'Autonomy is also set in two other places' : 'Autonomy is set in three places'}
      </p>
      <ul className="mt-1.5 space-y-1.5">
        {places.map(p => (
          <li key={p.key} className="text-xs leading-relaxed text-fg-2">
            {inRouter
              ? <Link to={p.to} className={LINK_CLS} data-testid={`autonomy-link-${p.key}`}>{p.label}</Link>
              : <a href={p.to} className={LINK_CLS} data-testid={`autonomy-link-${p.key}`}>{p.label}</a>}
            <span className="text-fg-3"> ({p.where})</span>
            <span className="block">{p.what}</span>
          </li>
        ))}
      </ul>
    </nav>
  )
}
