/**
 * Wire the iPhone app shell (obj 902334) once auth has resolved: deep links and
 * notification taps open their page in the app; push registers only when the
 * server has it on. A no-op in a browser or a Home Screen web app.
 */
import { useEffect, useRef } from 'react'
import { startNativeShell } from '../lib/nativeShell'
import { PWA_START_PATH } from '../lib/homeScreenApp'

export function useNativeShell(userId: number | null, loading: boolean, navigate: (path: string) => void): void {
  const nav = useRef(navigate)
  nav.current = navigate
  useEffect(() => {
    if (loading) return undefined
    return startNativeShell({
      signedIn: userId != null,
      open: path => {
        // Signed in: in-app navigation. Not yet: through the same-origin start route,
        // which reopens the session from the device pass and then lands on `path`.
        if (userId != null) nav.current(path)
        else window.location.assign(`${PWA_START_PATH}?next=${encodeURIComponent(path)}`)
      },
    })
  }, [loading, userId])
}
