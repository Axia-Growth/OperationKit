/**
 * Shared constant-time comparison helper for secrets and tokens (audit F20, obj 902484).
 */
import crypto from 'crypto'

/**
 * Constant-time string comparison for secrets and API tokens.
 * Never throws on length mismatch: both values are copied into zero-padded
 * buffers of the same length, so `crypto.timingSafeEqual` always runs over the
 * longer of the two and a shorter guess does not return early. The lengths are
 * compared only after that, so a padded prefix never counts as a match.
 *
 * obj 902541: this used to SHA-256 both values first. That was only a way to
 * get equal-length inputs, but it ran a fast hash over secrets (CodeQL
 * js/insufficient-password-hash); padding gets the same property with no hash.
 */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  const len = Math.max(ab.length, bb.length, 1)
  const pa = Buffer.alloc(len)
  const pb = Buffer.alloc(len)
  ab.copy(pa)
  bb.copy(pb)
  return crypto.timingSafeEqual(pa, pb) && ab.length === bb.length
}
