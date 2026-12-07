/**
 * live-redaction is a thin wrapper over secret-redaction (obj 902476, audit F12):
 * no local rule set, so the families the old copy missed (Supabase, Google) are
 * redacted in live progress too, and the two can never drift again.
 */
import { describe, it, expect } from 'vitest'
import { redactLive, redactLiveText } from './live-redaction.js'
import { PATTERN_RULES, redactText } from './secret-redaction.js'

const SUPABASE = 'sb_secret_' + 'Zx9Yw8Vu7Ts6Rq5Po4Nm3L'
const GOOGLE = 'AIza' + 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q'

describe('redactLive delegates to secret-redaction', () => {
  it('redacts a Supabase secret key (missing from the old local rules)', () => {
    const r = redactLive(`progress: using ${SUPABASE} now`)
    expect(r.text).toBe('progress: using [REDACTED:SUPABASE_KEY] now')
    expect(r.count).toBe(1)
  })

  it('redacts a Google API key (missing from the old local rules)', () => {
    const r = redactLive(`GOOGLE key ${GOOGLE} in the note`)
    expect(r.text).not.toContain(GOOGLE)
    expect(r.text).toContain('[REDACTED:GOOGLE_API_KEY]')
  })

  it('gives exactly what redactText gives, for one sample of every pattern family', () => {
    const samples = [
      '-----BEGIN RSA ' + 'PRIVATE KEY-----\nMIIabc\n-----END RSA ' + 'PRIVATE KEY-----',
      'eyJhbGciOiJIUzI1NiJ9' + '.eyJzdWIiOiIxMjM0NTY3ODkwIn0' + '.dozjgNryP4J3jVmNHl0w5N',
      'cc_live_' + 'abcdefghijklmnop1234',
      'sk-ant-' + 'api03-abcdefghijklmnop',
      'sk-proj-' + 'abcdefghijklmnopqrstuvwx',
      'sk_live_' + 'abcdefghijklmnop1234',
      SUPABASE,
      'ghp_' + 'abcdefghijklmnopqrstuvwxyz0123456789',
      'xoxb-' + '1234567890-abcdef',
      'AKIAIOSFODNN7EXAMPLE',
      GOOGLE,
      'postgres://app:dbpass_abc12345@db.internal:5432/app',
      'Authorization: Bearer abc123def456ghi789jkl',
      'api_key=Qw3rTy9Uiop',
    ]
    expect(samples.length).toBeGreaterThanOrEqual(PATTERN_RULES.length)
    for (const s of samples) {
      const live = redactLive(`x ${s} y`)
      expect(live).toEqual(redactText(`x ${s} y`))
      expect(live.count, s).toBeGreaterThan(0)
    }
  })

  it('still redacts known values from a caller-supplied env', () => {
    const value = 'vendortok_' + '0123456789abcdef'
    const env = { MY_VENDOR_TOKEN: value, PLAIN: 'not-a-secret-value-at-all' }
    const r = redactLive(`a ${value} b not-a-secret-value-at-all`, env)
    expect(r.text).toBe('a [REDACTED:MY_VENDOR_TOKEN] b not-a-secret-value-at-all')
  })

  it('is null/empty safe', () => {
    expect(redactLive('')).toEqual({ text: '', count: 0 })
    expect(redactLiveText(null)).toBeNull()
    expect(redactLiveText(undefined)).toBeNull()
    expect(redactLiveText('plain words')).toBe('plain words')
  })
})
