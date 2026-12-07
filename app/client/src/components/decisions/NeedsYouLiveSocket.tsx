import { useSyncExternalStore } from 'react'
import { pageSocketCount, subscribePageSocketCount, useWebSocket } from '../../hooks/useWebSocket'

/* obj 902546: the Needs you badges re-read on the server's `decisions_changed`
   ping. Most pages already hold a socket (board, Jobs, Bots, a loop); on one
   that does not (Needs you, Feed, Settings…) this mounts ONE standby socket so
   an answer on another tab or device still clears the badge at once. It goes
   away as soon as the page opens its own. */

function StandbySocket() {
  useWebSocket(() => {}, undefined, { standby: true })
  return null
}

export function NeedsYouLiveSocket() {
  const n = useSyncExternalStore(subscribePageSocketCount, pageSocketCount, pageSocketCount)
  return n === 0 ? <StandbySocket /> : null
}
