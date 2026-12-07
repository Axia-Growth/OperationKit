/**
 * Raises the alerts initDb() queued (obj 902473, audit F9). Lives outside the
 * db layer on purpose: the notifier imports ws/index (and through it node-pty),
 * and db/index.ts must not depend on either. index.ts calls this once after
 * boot; the link is the install's own public URL, never a hardcoded host.
 */
import type { BootAlert } from '../db/index.js'
import { notify } from './notifier.js'
import { resolvePublicBaseUrl } from '../lib/public-url.js'

export function publishBootAlerts(alerts: readonly BootAlert[]): void {
  if (alerts.length === 0) return
  let url: string | undefined
  try { url = resolvePublicBaseUrl() } catch { url = undefined }
  // notify() writes the alert row synchronously (before its first await) and
  // then best-effort emails/broadcasts; it never throws.
  for (const alert of alerts) void notify({ ...alert, url })
}
