/**
 * Push notifications to the iPhone app for Needs-you decisions (obj 902334).
 *
 * OFF, and wired. A push is sent only when BOTH hold, re-read on every decision:
 *   1. the switch: `settings.native_push_enabled = '1'` (env CC_NATIVE_PUSH_ENABLED
 *      wins; no row = off), and
 *   2. an APNs auth key, by NAME from the environment / Settings → Secrets:
 *      APNS_KEY_ID, APNS_TEAM_ID, APNS_KEY_P8 (the .p8 text). Optional
 *      APNS_BUNDLE_ID (default com.operationkit.app).
 * Until then `GET /api/native-push/status` says `enabled: false`, the app never
 * asks the person for notification permission, nothing registers, and
 * `kickDecisionPush` returns before doing any work.
 *
 * Who gets a push: every person with a registered phone who could answer the
 * decision in their own Needs you stack (obj 905148: Mine; `listDecisionQueue`, the decide route's own
 * rule), so a push never shows a person a question they cannot open. A decision
 * with no briefing (`incomplete`) is not in the stack, so it is not pushed.
 * The notification carries only the question (cut to 140 characters) and the
 * page to open (`path`): the card, else the loop, else Needs you.
 */
import crypto from 'crypto'
import http2 from 'http2'
import type Database from 'better-sqlite3'
import { initNativePushSchema } from '../db/schema/native-push.js'

export const NATIVE_PUSH_SETTING = 'native_push_enabled'
export const DEFAULT_BUNDLE_ID = 'com.operationkit.app'
export const APNS_HOSTS = { production: 'api.push.apple.com', development: 'api.sandbox.push.apple.com' } as const
const BODY_MAX = 140
const MAX_DEVICES_PER_USER = 10

export type PushEnvironment = keyof typeof APNS_HOSTS

export interface ApnsConfig {
  keyId: string
  teamId: string
  keyP8: string
  bundleId: string
}

export type NativePushReason = 'on' | 'switched_off' | 'no_apns_key'

export interface NativePushStatus {
  enabled: boolean
  reason: NativePushReason
}

function setting(db: Database.Database, key: string): string | undefined {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value
  } catch {
    return undefined
  }
}

/** The APNs key from the environment, or null when any part is missing. Never logged. */
export function apnsConfig(env: NodeJS.ProcessEnv = process.env): ApnsConfig | null {
  const keyId = (env.APNS_KEY_ID ?? '').trim()
  const teamId = (env.APNS_TEAM_ID ?? '').trim()
  const keyP8 = (env.APNS_KEY_P8 ?? '').trim()
  if (!keyId || !teamId || !keyP8.includes('PRIVATE KEY')) return null
  return { keyId, teamId, keyP8, bundleId: (env.APNS_BUNDLE_ID ?? '').trim() || DEFAULT_BUNDLE_ID }
}

/** Is push on? Both the switch and the key are needed; the switch alone does nothing. */
export function nativePushStatus(db: Database.Database, env: NodeJS.ProcessEnv = process.env): NativePushStatus {
  const raw = env.CC_NATIVE_PUSH_ENABLED ?? setting(db, NATIVE_PUSH_SETTING)
  if (raw !== '1') return { enabled: false, reason: 'switched_off' }
  if (!apnsConfig(env)) return { enabled: false, reason: 'no_apns_key' }
  return { enabled: true, reason: 'on' }
}

// ── devices ──────────────────────────────────────────────────────────────────

export interface DeviceRow {
  id: number
  user_id: number
  platform: 'ios'
  token: string
  environment: PushEnvironment
  label: string
  created_at: string
  last_seen_at: string
  last_push_at: string | null
  last_error: string | null
  revoked_at: string | null
}

export class NativePushError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'bad_request') {
    super(message)
  }
}

/** An APNs device token: hex, 32 bytes today, up to 100 bytes allowed by Apple. */
export function normalizeDeviceToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const t = raw.trim().toLowerCase()
  return /^[0-9a-f]{64,200}$/.test(t) && t.length % 2 === 0 ? t : null
}

/**
 * Register (or re-register) this person's phone. A token already held by
 * another person moves to this one: the phone is signed in as them now.
 */
export function registerDevice(
  db: Database.Database,
  userId: number,
  input: { token?: unknown; platform?: unknown; environment?: unknown; label?: unknown },
): DeviceRow {
  initNativePushSchema(db)
  const token = normalizeDeviceToken(input.token)
  if (!token) throw new NativePushError('token must be the APNs device token (hex)', 400, 'bad_token')
  if (input.platform !== undefined && input.platform !== 'ios') throw new NativePushError('platform must be ios', 400, 'bad_platform')
  const environment: PushEnvironment = input.environment === 'development' ? 'development' : 'production'
  if (input.environment !== undefined && input.environment !== 'production' && input.environment !== 'development') {
    throw new NativePushError('environment must be production or development', 400, 'bad_environment')
  }
  const label = typeof input.label === 'string' ? input.label.trim().slice(0, 80) : ''
  const tx = db.transaction(() => {
    const existing = db.prepare('SELECT id FROM native_push_devices WHERE token = ?').get(token) as { id: number } | undefined
    if (existing) {
      db.prepare(
        `UPDATE native_push_devices SET user_id = ?, environment = ?, label = CASE WHEN ? = '' THEN label ELSE ? END,
                last_seen_at = datetime('now'), revoked_at = NULL, last_error = NULL WHERE id = ?`,
      ).run(userId, environment, label, label, existing.id)
      return existing.id
    }
    const live = (db.prepare('SELECT COUNT(*) AS n FROM native_push_devices WHERE user_id = ? AND revoked_at IS NULL').get(userId) as { n: number }).n
    if (live >= MAX_DEVICES_PER_USER) {
      // Keep the newest: retire the phone that has been quiet longest.
      db.prepare(
        `UPDATE native_push_devices SET revoked_at = datetime('now'), last_error = 'replaced by a newer phone'
          WHERE id = (SELECT id FROM native_push_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_seen_at ASC, id ASC LIMIT 1)`,
      ).run(userId)
    }
    return Number(
      db.prepare('INSERT INTO native_push_devices (user_id, platform, token, environment, label) VALUES (?, ?, ?, ?, ?)')
        .run(userId, 'ios', token, environment, label).lastInsertRowid,
    )
  })
  const id = tx()
  return db.prepare('SELECT * FROM native_push_devices WHERE id = ?').get(id) as DeviceRow
}

/** This person's live phones, without the token (a list view never needs it). */
export function listDevices(db: Database.Database, userId: number): Array<Omit<DeviceRow, 'token'>> {
  initNativePushSchema(db)
  return db
    .prepare(
      `SELECT id, user_id, platform, environment, label, created_at, last_seen_at, last_push_at, last_error, revoked_at
         FROM native_push_devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_seen_at DESC`,
    )
    .all(userId) as Array<Omit<DeviceRow, 'token'>>
}

export function revokeDevice(db: Database.Database, id: number, userId: number): boolean {
  initNativePushSchema(db)
  return db
    .prepare("UPDATE native_push_devices SET revoked_at = datetime('now') WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
    .run(id, userId).changes > 0
}

// ── what a decision push says, and to whom ───────────────────────────────────

export interface PushMessage {
  title: string
  body: string
  /** The page the app opens on tap: a same-origin path. */
  path: string
  decisionId: number
}

interface DecisionLite { id: number; objective_id: number | null; loop_id: number | null; question: string; incomplete: number; state: string }

/** The notification for one decision, or null when it is not an open, briefed ask. */
export function decisionPushMessage(db: Database.Database, decisionId: number): PushMessage | null {
  const d = db
    .prepare('SELECT id, objective_id, loop_id, question, incomplete, state FROM decisions WHERE id = ?')
    .get(decisionId) as DecisionLite | undefined
  if (!d || d.state !== 'open' || d.incomplete) return null
  const q = (d.question || '').replace(/\s+/g, ' ').trim()
  const body = q.length > BODY_MAX ? `${q.slice(0, BODY_MAX - 1).trimEnd()}…` : q || 'A decision is waiting for you.'
  const path = d.objective_id != null ? `/o/${d.objective_id}` : d.loop_id != null ? `/loops/${d.loop_id}` : '/needs-you'
  return { title: 'Needs you', body, path, decisionId: d.id }
}

/** People with a live phone who may answer this decision (the Needs you stack's own rule). */
export async function decisionPushRecipients(db: Database.Database, decisionId: number): Promise<number[]> {
  initNativePushSchema(db)
  const { listDecisionQueue } = await import('./decision-queue.js')
  const people = db
    .prepare(
      `SELECT DISTINCT u.id, u.role FROM native_push_devices p JOIN users u ON u.id = p.user_id
        WHERE p.revoked_at IS NULL ORDER BY u.id`,
    )
    .all() as Array<{ id: number; role: string }>
  const out: number[] = []
  for (const p of people) {
    if (listDecisionQueue(db, { id: p.id, role: p.role }).some(item => item.decision?.id === decisionId)) out.push(p.id)
  }
  return out
}

// ── sending ──────────────────────────────────────────────────────────────────

export type SendResult = { ok: true } | { ok: false; gone: boolean; reason: string }

export interface PushSender {
  send(device: Pick<DeviceRow, 'token' | 'environment'>, message: PushMessage): Promise<SendResult>
  close?(): void
}

/** The APNs JSON payload. `path` sits beside `aps`, where the app reads `notification.data.path`. */
export function apnsPayload(message: PushMessage): Record<string, unknown> {
  return {
    aps: { alert: { title: message.title, body: message.body }, sound: 'default', 'thread-id': 'needs-you' },
    path: message.path,
    decision_id: message.decisionId,
  }
}

/** A provider token for APNs: ES256 over {iss: team, iat}, header kid = key id. */
export function apnsProviderToken(cfg: Pick<ApnsConfig, 'keyId' | 'teamId' | 'keyP8'>, nowSec: number): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const unsigned = `${b64({ alg: 'ES256', kid: cfg.keyId })}.${b64({ iss: cfg.teamId, iat: nowSec })}`
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: cfg.keyP8, dsaEncoding: 'ieee-p1363' })
  return `${unsigned}.${sig.toString('base64url')}`
}

/** APNs over HTTP/2 (node:http2, no dependency). Apple wants one token reused for up to an hour. */
export function apnsSender(cfg: ApnsConfig, now: () => number = Date.now): PushSender {
  let token: { value: string; at: number } | null = null
  const sessions = new Map<PushEnvironment, http2.ClientHttp2Session>()
  const providerToken = () => {
    const t = now()
    if (!token || t - token.at > 50 * 60 * 1000) token = { value: apnsProviderToken(cfg, Math.floor(t / 1000)), at: t }
    return token.value
  }
  const session = (env: PushEnvironment) => {
    const open = sessions.get(env)
    if (open && !open.closed && !open.destroyed) return open
    const s = http2.connect(`https://${APNS_HOSTS[env]}`)
    s.on('error', () => sessions.delete(env))
    s.on('close', () => sessions.delete(env))
    sessions.set(env, s)
    return s
  }
  return {
    send(device, message) {
      return new Promise<SendResult>(resolve => {
        let status = 0
        let body = ''
        let req: http2.ClientHttp2Stream
        try {
          req = session(device.environment).request({
            ':method': 'POST',
            ':path': `/3/device/${device.token}`,
            authorization: `bearer ${providerToken()}`,
            'apns-topic': cfg.bundleId,
            'apns-push-type': 'alert',
            'apns-priority': '10',
            'apns-expiration': String(Math.floor(now() / 1000) + 24 * 60 * 60),
            'content-type': 'application/json',
          })
        } catch (err) {
          resolve({ ok: false, gone: false, reason: err instanceof Error ? err.message : 'request failed' })
          return
        }
        req.setTimeout(15_000, () => req.close(http2.constants.NGHTTP2_CANCEL))
        req.on('response', h => { status = Number(h[':status']) || 0 })
        req.setEncoding('utf8')
        req.on('data', (c: string) => { body += c })
        req.on('error', err => resolve({ ok: false, gone: false, reason: err.message }))
        req.on('close', () => {
          if (status === 200) return resolve({ ok: true })
          let reason = `HTTP ${status || 'no response'}`
          try { reason = (JSON.parse(body) as { reason?: string }).reason || reason } catch { /* keep status */ }
          resolve({ ok: false, gone: status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered', reason })
        })
        req.end(JSON.stringify(apnsPayload(message)))
      })
    },
    close() {
      for (const s of sessions.values()) s.close()
      sessions.clear()
    },
  }
}

export interface NotifyResult { sent: number; failed: number; skipped?: NativePushReason | 'not_pushable' }

/** Send the Needs-you push for one decision. Never throws. */
export async function notifyDecisionRaised(
  db: Database.Database,
  decisionId: number,
  deps: { env?: NodeJS.ProcessEnv; sender?: PushSender } = {},
): Promise<NotifyResult> {
  const env = deps.env ?? process.env
  const status = nativePushStatus(db, env)
  if (!status.enabled) return { sent: 0, failed: 0, skipped: status.reason }
  const message = decisionPushMessage(db, decisionId)
  if (!message) return { sent: 0, failed: 0, skipped: 'not_pushable' }
  const people = await decisionPushRecipients(db, decisionId)
  if (!people.length) return { sent: 0, failed: 0 }
  const devices = db
    .prepare(`SELECT * FROM native_push_devices WHERE revoked_at IS NULL AND user_id IN (${people.map(() => '?').join(',')})`)
    .all(...people) as DeviceRow[]
  const sender = deps.sender ?? apnsSender(apnsConfig(env) as ApnsConfig)
  let sent = 0
  let failed = 0
  try {
    for (const device of devices) {
      const r = await sender.send(device, message)
      if (r.ok) {
        sent++
        db.prepare("UPDATE native_push_devices SET last_push_at = datetime('now'), last_error = NULL WHERE id = ?").run(device.id)
      } else {
        failed++
        db.prepare(`UPDATE native_push_devices SET last_error = ?${r.gone ? ", revoked_at = datetime('now')" : ''} WHERE id = ?`)
          .run(r.reason.slice(0, 200), device.id)
      }
    }
  } finally {
    if (!deps.sender) sender.close?.()
  }
  return { sent, failed }
}

/**
 * Fire-and-forget hook for the decision raise path (services/decisions.ts).
 * Off = returns at once, before any async work. On = sends after the raise has
 * committed; any failure is logged, never thrown into the raise.
 */
export function kickDecisionPush(db: Database.Database, decisionId: number, env: NodeJS.ProcessEnv = process.env): void {
  try {
    if (!nativePushStatus(db, env).enabled) return
  } catch {
    return
  }
  setImmediate(() => {
    notifyDecisionRaised(db, decisionId, { env })
      .then(r => { if (r.sent || r.failed) console.log(`[native-push] decision #${decisionId}: sent ${r.sent}, failed ${r.failed}`) })
      .catch(err => console.warn(`[native-push] decision #${decisionId}: ${err instanceof Error ? err.message : String(err)}`))
  })
}
