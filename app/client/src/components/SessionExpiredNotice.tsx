/**
 * The "your sign-in session expired" prompt (obj 904809).
 *
 * `RequestErrorAlert` is the inline error for a failed action: the plain
 * message, plus a one-click Refresh when the session ran out. `SessionExpiredBanner`
 * is the app-wide strip that shows as soon as any request (or the check on
 * returning to the tab) finds the session gone.
 */
import { useEffect } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button, cn } from './ui'
import { reloadApp } from '../lib/homeScreenApp'
import { SESSION_EXPIRED_MESSAGE, startSessionWatch, useSessionExpired } from '../lib/sessionExpiry'

/** A failed action as shown to the person: the words and whether a sign-in fixes it. */
export interface RequestErrorView {
  message: string
  sessionExpired?: boolean
}

export function RequestErrorAlert({
  error,
  className,
  testId = 'request-error',
}: {
  error: RequestErrorView | null
  className?: string
  testId?: string
}) {
  if (!error) return null
  return (
    <div
      role="alert"
      data-testid={testId}
      data-session-expired={error.sessionExpired ? '1' : '0'}
      className={cn('flex flex-wrap items-center gap-2 rounded-md bg-sig-bad-tint px-3 py-2 text-body-sm text-sig-bad-text', className)}
    >
      <span className="min-w-0 flex-1">{error.message}</span>
      {error.sessionExpired && (
        <Button size="sm" variant="secondary" onClick={() => reloadApp()}>
          <RefreshCw className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
          Refresh and sign in
        </Button>
      )}
    </div>
  )
}

/** App-wide strip: shown once a request finds the sign-in session gone. */
export function SessionExpiredBanner() {
  const expired = useSessionExpired()
  useEffect(() => startSessionWatch(window), [])
  if (!expired) return null
  return (
    <div
      role="alert"
      data-testid="session-expired-banner"
      className="fixed inset-x-0 top-0 z-[100] flex flex-wrap items-center justify-center gap-3 bg-raised px-4 py-2 text-body-sm text-primary shadow-md"
      style={{ paddingTop: 'max(0.5rem, env(safe-area-inset-top))' }}
    >
      <span>{SESSION_EXPIRED_MESSAGE}</span>
      <Button size="sm" variant="primary" onClick={() => reloadApp()}>
        <RefreshCw className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
        Refresh
      </Button>
    </div>
  )
}
