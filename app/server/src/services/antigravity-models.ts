/**
 * Gemini models a Google AI subscription seat actually offers (obj 901948).
 *
 * After a seat signs in (and on Test now), `agy models` runs with HOME = that
 * seat, and the registry is brought in line with what the subscription lists:
 *   - a listed id with no row is filed as an 'antigravity' row
 *     (source='provider'); Neon ids are filed ENABLED (that is the point of the
 *     card), any other Gemini id DISABLED for an admin to switch on in
 *     Settings → Models — the same rule the provider refresh uses;
 *   - a listed id that has a row gets last_seen_at;
 *   - a SEEDED Neon row the subscription does not list is switched off, so the
 *     picker never offers an id the CLI would reject. An admin-touched row
 *     (anything not source='seed') and the default/planner are left alone.
 * An empty or unreadable list changes nothing.
 */
import { spawnSync } from 'child_process'
import type Database from 'better-sqlite3'
import { getDb } from '../db/index.js'
import {
  ANTIGRAVITY_NON_SUBSCRIPTION_ENV,
  ANTIGRAVITY_SESSION_ENV,
  antigravityModelLabel,
  parseAgyModels,
  shellSafePath,
} from './antigravity-engine.js'

export interface AntigravityModelsReport {
  listed: string[]
  added: string[]
  disabled: string[]
  error?: string
}

/** Run `agy models` as ccuser with HOME = the seat. Returns stdout+stderr, or an error. */
export function runAgyModels(homeDir: string, timeoutMs = 45_000): { output: string; error?: string } {
  if (!shellSafePath(homeDir)) return { output: '', error: 'seat home path is not shell-safe' }
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, TZ: 'UTC', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent', ...ANTIGRAVITY_SESSION_ENV }
  for (const k of ANTIGRAVITY_NON_SUBSCRIPTION_ENV) delete env[k]
  const asCcuser = process.getuid?.() === 0
  const cmd = asCcuser ? 'runuser' : 'agy'
  const args = asCcuser ? ['-u', 'ccuser', '--', 'env', `HOME=${homeDir}`, 'agy', 'models'] : ['models']
  try {
    const r = spawnSync(cmd, args, { env, encoding: 'utf-8', timeout: timeoutMs })
    const output = `${r.stdout || ''}\n${r.stderr || ''}`
    if (r.error) return { output, error: r.error.message }
    if (r.status !== 0) return { output, error: `agy models exited ${r.status}` }
    return { output }
  } catch (err) {
    return { output: '', error: err instanceof Error ? err.message : String(err) }
  }
}

/** Bring the registry in line with `listed` (see the module comment). Pure DB work; testable. */
export function applyAntigravityModelList(db: Database.Database, listed: string[], now = new Date().toISOString()): AntigravityModelsReport {
  const report: AntigravityModelsReport = { listed, added: [], disabled: [] }
  if (listed.length === 0) return report
  const get = db.prepare('SELECT id, engine FROM models WHERE id = ?')
  const ins = db.prepare(
    "INSERT INTO models (id, label, engine, enabled, is_default, is_planner, sort_order, source, discovered_at, last_seen_at) VALUES (?, ?, 'antigravity', ?, 0, 0, ?, 'provider', ?, ?)",
  )
  const seen = db.prepare("UPDATE models SET last_seen_at = ? WHERE id = ? AND engine = 'antigravity'")
  db.transaction(() => {
    listed.forEach((id, i) => {
      const row = get.get(id) as { id: string; engine: string } | undefined
      if (!row) {
        ins.run(id, antigravityModelLabel(id), /neon/i.test(id) ? 1 : 0, 70 + i, now, now)
        report.added.push(id)
      } else {
        seen.run(now, id)
      }
    })
    const seeded = db.prepare(
      "SELECT id FROM models WHERE engine = 'antigravity' AND source = 'seed' AND enabled = 1 AND is_default = 0 AND is_planner = 0",
    ).all() as { id: string }[]
    const off = db.prepare("UPDATE models SET enabled = 0, updated_at = datetime('now') WHERE id = ?")
    for (const r of seeded) {
      if (!listed.includes(r.id)) {
        off.run(r.id)
        report.disabled.push(r.id)
      }
    }
  })()
  return report
}

/** `agy models` on this seat, then apply the list. Never throws. */
export function refreshAntigravityModels(homeDir: string): AntigravityModelsReport {
  const run = runAgyModels(homeDir)
  const listed = parseAgyModels(run.output)
  if (listed.length === 0) {
    return { listed, added: [], disabled: [], error: run.error || 'agy models listed no Gemini models' }
  }
  try {
    const report = applyAntigravityModelList(getDb(), listed)
    console.log(`[antigravity] models listed=${listed.length} added=${report.added.join(',') || '-'} disabled=${report.disabled.join(',') || '-'}`)
    return report
  } catch (err) {
    return { listed, added: [], disabled: [], error: err instanceof Error ? err.message : String(err) }
  }
}
