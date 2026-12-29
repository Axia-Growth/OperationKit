import { FilterDropdown } from '../components/FilterDropdown'

type ConnectionState = 'connected' | 'reconnecting' | 'disconnected' | string

const CONN_DOT: Record<string, string> = {
  connected: 'bg-[color:var(--ok-verify)]',
  reconnecting: 'bg-[color:var(--ok-amber)]',
}
const connText = (s: ConnectionState) =>
  s === 'connected' ? 'On' : s === 'reconnecting' ? 'Reconnecting…' : 'Disconnected'

/**
 * The board's secondary status, behind ONE quiet menu (obj 904935).
 *
 * The header used to print three status chips side by side next to its
 * buttons: "N to review", the live-updates dot with "Reconnecting…", and the
 * card count. They all compete with "N need you", the one number that asks for
 * the person. Now the header keeps that number, and this menu holds the rest:
 * its trigger is a plain dot (the live-updates colour) and the card count; the
 * panel lists every status as a row. Nothing was removed.
 */
export function BoardStatus({
  needs, ready, shown, total, connectionState, loadError,
}: {
  /** The shared Needs-you total (obj 904952), the same number the header shows. */
  needs: number
  /** Cards in the Ready for review lane. */
  ready: number
  /** Top-level cards after the filters. */
  shown: number
  /** Top-level cards before the filters. */
  total: number
  connectionState: ConnectionState
  /** The card list failed to load: there is no count to show. */
  loadError?: boolean
}) {
  const cards = loadError
    ? 'Cards not loaded'
    : shown === total ? `${total} cards` : `${shown} of ${total} cards`
  const live = connectionState === 'connected'
  const liveLine = `live updates ${live ? 'on' : connectionState === 'reconnecting' ? 'reconnecting' : 'off'}`
  const row = 'flex items-center justify-between gap-6 px-3 py-1.5 text-label'
  return (
    <span className="board-header-status">
      <FilterDropdown
        testId="board-status"
        label=""
        ariaLabel={`Board status: ${cards}, ${ready} to review, ${liveLine}`}
        title="Board status: cards shown, cards to review, live updates"
        icon={
          <span
            aria-hidden="true"
            data-testid="board-conn-dot"
            data-state={connectionState}
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${CONN_DOT[connectionState] ?? 'bg-[color:var(--ok-alarm)]'}`}
          />
        }
        value={
          <span className="whitespace-nowrap text-xs font-normal text-fg-3">
            {live ? '' : `${connText(connectionState)} · `}{cards}
          </span>
        }
        align="right"
        panelClassName="w-60"
        triggerClassName="h-8 border-transparent bg-transparent px-2 hover:border-transparent hover:bg-hover"
      >
        {() => (
          <dl data-testid="board-status-panel" className="py-0.5">
            <div className={row}>
              <dt className="text-secondary">Need you</dt>
              <dd className="font-mono font-semibold text-sig-needs-text">{needs}</dd>
            </div>
            <div className={row} data-testid="board-ready-count">
              <dt className="text-secondary">To review</dt>
              <dd className="font-mono font-semibold text-sig-review-text">{ready}</dd>
            </div>
            <div className={row} data-testid="board-card-count">
              <dt className="text-secondary">Cards shown</dt>
              <dd className="tabular-nums text-primary">{loadError ? 'Not loaded' : shown === total ? total : `${shown} of ${total}`}</dd>
            </div>
            <div className={row} data-testid="board-live-updates">
              <dt className="text-secondary">Live updates</dt>
              <dd className="text-primary">{connText(connectionState)}</dd>
            </div>
          </dl>
        )}
      </FilterDropdown>
    </span>
  )
}
