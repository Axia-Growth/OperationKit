/**
 * Redaction for live, mid-run worker output served over the API (obj 715699):
 * progress notes/results, objective-memory artifacts, sandbox output and flow
 * step details.
 *
 * Since obj 902476 (audit F12) this module holds NO rules of its own: it is a
 * thin wrapper over `secret-redaction.ts` `redactText` (known secret values from
 * the secrets store, process env and configured .env files, then every pattern
 * family). The old 11 local rules had drifted from that set and missed Supabase
 * (`sb_secret_…`) and Google (`AIza…`) keys. Every caller still goes through
 * `redactLive`, so a new family added to `PATTERN_RULES` reaches live output too.
 */
import { isSecretEnvEntry, redactText, type RedactResult } from './secret-redaction.js'

export type RedactionResult = RedactResult

/**
 * Secret-looking entries of the env, read on EVERY call. The shared registry
 * also holds `process.env`, but caches it for a minute; live output keeps the
 * old guarantee that a secret set a moment ago is already redacted, and a
 * caller may pass another env (a child process env, tests).
 */
function extraFromEnv(env: NodeJS.ProcessEnv): Map<string, string> | undefined {
  const extra = new Map<string, string>()
  for (const [name, value] of Object.entries(env)) {
    if (value && isSecretEnvEntry(name, value) && !extra.has(value)) extra.set(value, name)
  }
  return extra.size ? extra : undefined
}

export function redactLive(text: string, env: NodeJS.ProcessEnv = process.env): RedactionResult {
  if (!text) return { text: text ?? '', count: 0 }
  return redactText(text, extraFromEnv(env))
}

/** Convenience: redact and return just the string (null-safe). */
export function redactLiveText(text: string | null | undefined): string | null {
  if (text == null) return null
  return redactLive(text).text
}
