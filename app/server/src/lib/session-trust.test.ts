/**
 * obj 718944 — per-session token + flag-gated spawn env.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const TMP_DB = path.join(os.tmpdir(), `cc-session-trust-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB
process.env.JWT_SECRET = 'test-secret-session-trust-xx'

const { initDb, getDb } = await import('../db/index.js')
const trust = await import('./session-trust.js')
const { applySessionTrustEnv } = await import('../services/session-spawn-env.js')

function setFlag(key: string, on: boolean) {
  getDb().prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, on ? '1' : '0')
}

beforeAll(() => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
})

beforeEach(() => {
  setFlag(trust.VERIFIED_SENDER_FLAG, false)
  setFlag(trust.SESSION_SECRET_ACCESS_FLAG, false)
  // obj 900204 added a THIRD flag that, unlike these two, defaults ON. The
  // original "all flags off" cases below are about the obj-718944 flags, so
  // they pin it off explicitly; the new cases exercise the default.
  setFlag(trust.SESSION_KB_ACCESS_FLAG, false)
})

describe('session token', () => {
  it('round-trips claims', () => {
    const t = trust.mintSessionToken({ objectiveId: 42, workspace: 'example', actingUserId: 1 })
    expect(t.startsWith('ccs_')).toBe(true)
    expect(trust.verifySessionToken(t)).toEqual({ objectiveId: 42, workspace: 'example', actingUserId: 1 })
  })

  it('round-trips a READ-ONLY token (obj 901525 — the reviewer), omitting the flag on an ordinary token', () => {
    const ro = trust.mintSessionToken({ objectiveId: 42, workspace: 'example', actingUserId: 1, readOnly: true })
    // Minted without `kind`, a read-only token reads as the reviewer (issue #166: only reviewers were ever read-only).
    expect(trust.verifySessionToken(ro)).toEqual({ objectiveId: 42, workspace: 'example', actingUserId: 1, readOnly: true, kind: 'reviewer' })
    // An ordinary token has no `readOnly` key at all — not `readOnly: false`.
    const rw = trust.mintSessionToken({ objectiveId: 42, workspace: 'example', actingUserId: 1 })
    expect(trust.verifySessionToken(rw)).toEqual({ objectiveId: 42, workspace: 'example', actingUserId: 1 })
    expect(Object.prototype.hasOwnProperty.call(trust.verifySessionToken(rw) ?? {}, 'readOnly')).toBe(false)
  })

  it('round-trips the session KIND (issue #166), and an ordinary token has none', () => {
    for (const kind of ['worker', 'arena', 'followup', 'planner', 'reviewer'] as const) {
      const t = trust.mintSessionToken({ objectiveId: 42, workspace: 'example', actingUserId: 1, kind })
      expect(trust.verifySessionToken(t)).toEqual({ objectiveId: 42, workspace: 'example', actingUserId: 1, kind })
    }
    const plain = trust.verifySessionToken(trust.mintSessionToken({ objectiveId: 42, workspace: 'example', actingUserId: 1 }))
    expect(Object.prototype.hasOwnProperty.call(plain ?? {}, 'kind')).toBe(false)
  })

  it('a legacy READ-ONLY payload with no kind claim verifies as the reviewer (tokens minted before #166)', () => {
    // Minted without `kind`: the payload is exactly {o,w,u,e,ro:1}, as before #166.
    const legacy = trust.mintSessionToken({ objectiveId: 42, workspace: 'example', actingUserId: 1, readOnly: true })
    expect(JSON.parse(Buffer.from(legacy.slice(4).split('.')[0], 'base64url').toString())).not.toHaveProperty('k')
    expect(trust.verifySessionToken(legacy)).toEqual({ objectiveId: 42, workspace: 'example', actingUserId: 1, readOnly: true, kind: 'reviewer' })
  })

  it('rejects a tampered payload (cannot re-point the token at another card/workspace)', () => {
    const t = trust.mintSessionToken({ objectiveId: 42, workspace: 'example', actingUserId: 1 })
    const [payload, mac] = t.slice(4).split('.')
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), o: 43, w: 'example2' })).toString('base64url')
    expect(trust.verifySessionToken(`ccs_${forged}.${mac}`)).toBeNull()
  })

  it('rejects expired tokens and junk', () => {
    const t = trust.mintSessionToken({ objectiveId: 1, workspace: 'w', actingUserId: null }, 1000, 10)
    expect(trust.verifySessionToken(t, 2000)).toBeNull()
    expect(trust.verifySessionToken('ccs_nope')).toBeNull()
    expect(trust.verifySessionToken('cc_live_x')).toBeNull()
  })

  it('reads the token from X-CC-Session-Token or Bearer ccs_', () => {
    expect(trust.sessionTokenFromHeaders({ 'x-cc-session-token': 'ccs_a.b' })).toBe('ccs_a.b')
    expect(trust.sessionTokenFromHeaders({ authorization: 'Bearer ccs_a.b' })).toBe('ccs_a.b')
    expect(trust.sessionTokenFromHeaders({ authorization: 'Bearer cc_live_x' })).toBeNull()
  })
})

describe('applySessionTrustEnv', () => {
  const obj = { id: 9, workspace: 'example' }

  it('every flag off: env is untouched (JWT_SECRET stays, no token)', () => {
    const env: Record<string, string> = { JWT_SECRET: 'x', A: '1' }
    applySessionTrustEnv(env, obj, 1)
    expect(env).toEqual({ JWT_SECRET: 'x', A: '1' })
  })

  it('every flag off: still drops the card browser Access service token (obj 901106)', () => {
    const env: Record<string, string> = { A: '1', CARD_BROWSER_CF_ACCESS_CLIENT_ID: 'id', CARD_BROWSER_CF_ACCESS_CLIENT_SECRET: 's' }
    applySessionTrustEnv(env, obj, 1)
    expect(env).toEqual({ A: '1' })
  })

  it('stamps flag: drops the signing key so a session cannot mint an owner cookie', () => {
    setFlag(trust.VERIFIED_SENDER_FLAG, true)
    const env: Record<string, string> = { JWT_SECRET: 'x', CC_JWT_SECRET: 'y', A: '1' }
    applySessionTrustEnv(env, obj, 1)
    expect(env.JWT_SECRET).toBeUndefined()
    expect(env.CC_JWT_SECRET).toBeUndefined()
    expect(env.CC_STRIP_SIGNING_SECRETS).toBe('1')
    expect(env.CC_SESSION_TOKEN).toBeUndefined()
  })

  it('secret-access flag: mints a token scoped to this card + workspace', () => {
    setFlag(trust.SESSION_SECRET_ACCESS_FLAG, true)
    const env: Record<string, string> = { JWT_SECRET: 'x' }
    applySessionTrustEnv(env, obj, 3)
    expect(env.JWT_SECRET).toBeUndefined()
    expect(env.CC_OBJECTIVE_ID).toBe('9')
    // A spawn names its session kind (default worker) so the reviewer-only
    // rubric lock can tell a worker's token from the reviewer's (issue #166).
    expect(trust.verifySessionToken(env.CC_SESSION_TOKEN)).toEqual({ objectiveId: 9, workspace: 'example', actingUserId: 3, kind: 'worker' })
  })

  // ── obj 900204: knowledge-base access ─────────────────────────────────────

  it('kb-access flag DEFAULTS ON, so a plain spawn carries the scoped token', () => {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(trust.SESSION_KB_ACCESS_FLAG)
    expect(trust.sessionKbAccessEnabled()).toBe(true)
    const env: Record<string, string> = { JWT_SECRET: 'x', CC_JWT_SECRET: 'y', A: '1' }
    applySessionTrustEnv(env, obj, 7)
    expect(trust.verifySessionToken(env.CC_SESSION_TOKEN)).toEqual({ objectiveId: 9, workspace: 'example', actingUserId: 7, kind: 'worker' })
    expect(env.CC_OBJECTIVE_ID).toBe('9')
    expect(env.A).toBe('1')
  })

  it('and ALWAYS drops the signing key alongside it — otherwise the scope is forgeable', () => {
    // A session holding JWT_SECRET could mint itself a token for ANY workspace,
    // which would defeat the whole point of scoping /api/files + /api/docs.
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(trust.SESSION_KB_ACCESS_FLAG)
    const env: Record<string, string> = { JWT_SECRET: 'x', CC_JWT_SECRET: 'y' }
    applySessionTrustEnv(env, obj, 7)
    expect(env.JWT_SECRET).toBeUndefined()
    expect(env.CC_JWT_SECRET).toBeUndefined()
    expect(env.CC_STRIP_SIGNING_SECRETS).toBe('1')
  })

  it('turning the flag off restores the previous no-token spawn env', () => {
    setFlag(trust.SESSION_KB_ACCESS_FLAG, false)
    const env: Record<string, string> = { JWT_SECRET: 'x', A: '1' }
    applySessionTrustEnv(env, obj, 7)
    expect(env).toEqual({ JWT_SECRET: 'x', A: '1' })
  })
})

describe('verified_sender_stamps defaults ON (obj 900452)', () => {
  it('no settings row → ON; only an explicit "0" row turns it off', () => {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(trust.VERIFIED_SENDER_FLAG)
    expect(trust.verifiedSenderStampsEnabled(undefined, {})).toBe(true)
    setFlag(trust.VERIFIED_SENDER_FLAG, false)
    expect(trust.verifiedSenderStampsEnabled(undefined, {})).toBe(false)
    setFlag(trust.VERIFIED_SENDER_FLAG, true)
    expect(trust.verifiedSenderStampsEnabled(undefined, {})).toBe(true)
  })

  it('env CC_VERIFIED_SENDER_STAMPS wins over the row', () => {
    setFlag(trust.VERIFIED_SENDER_FLAG, false)
    expect(trust.verifiedSenderStampsEnabled(undefined, { CC_VERIFIED_SENDER_STAMPS: '1' })).toBe(true)
    setFlag(trust.VERIFIED_SENDER_FLAG, true)
    expect(trust.verifiedSenderStampsEnabled(undefined, { CC_VERIFIED_SENDER_STAMPS: '0' })).toBe(false)
  })

  it('a default-ON spawn strips the signing key (no row written)', () => {
    getDb().prepare('DELETE FROM settings WHERE key = ?').run(trust.VERIFIED_SENDER_FLAG)
    const env: Record<string, string> = { JWT_SECRET: 'x', A: '1' }
    applySessionTrustEnv(env, { id: 9, workspace: 'example' }, 1)
    expect(env.JWT_SECRET).toBeUndefined()
    expect(env.CC_STRIP_SIGNING_SECRETS).toBe('1')
  })
})
