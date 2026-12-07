/**
 * The operator-only seed (obj 902485, audit F21).
 *
 * Runtime code under `db/` and `services/` used to hardcode the original
 * operator's customer platforms: their repos and dev-feedback integrations
 * (`db/schema/development.ts`), their three morning routines (`db/index.ts`) and
 * the two dev-feedback bridge instances (`services/dev-feedback-bridge.ts`).
 * None of that belongs to the product. It now lives in ONE data file that the
 * operator keeps next to the server package, and a fresh install has none of it.
 *
 * File precedence (mirrors `seed.agents.json` / `seed.content-owners.json`):
 *   1. `SEED_OPERATOR_PATH` when set. The value `none` (or an empty string)
 *      means "no operator seed" — the test bootstrap uses it so every suite is
 *      hermetic whether or not the file exists in the checkout.
 *   2. `app/server/seed.operator.json` next to the running server package.
 *   3. `<CC_REPO_DIR>/app/server/seed.operator.json` — the live checkout. The
 *      operator's container bind-mounts only `app/server/src`, so until an image
 *      rebuild copies the file in, (2) does not exist there; the checkout is
 *      mounted at its host path, so a code-only deploy still finds the seed.
 * No file = an empty seed: nothing is seeded and the bridge has no instances.
 * `seed.operator.example.json` documents the shape and is NEVER loaded.
 *
 * The private repo tracks `app/server/seed.operator.json` so the operator's live
 * checkout keeps exactly the rows and routines it had; `scripts/oss-strip-paths.txt`
 * strips it from the public mirror.
 *
 * Path tokens in string values are expanded at load: `${PROJECTS_DIR}`,
 * `${AI_WORKSPACE_DIR}` (both from `config.ts`). This module imports nothing
 * else from the app, so `db/` gains no import cycle.
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { AI_WORKSPACE_DIR, CC_REPO_DIR, PROJECTS_DIR } from '../config.js'

export interface OperatorRepoSeed {
  workspace: string
  name: string
  github: string
  repo_path: string
  stack: string[]
}

export interface OperatorIntegrationSeed {
  workspace: string
  config: Record<string, unknown>
  status: string
}

export interface OperatorRoutineSeed {
  name: string
  cron_expr: string
  template: Record<string, unknown>
  /** 0/1; only used on first insert (INSERT OR IGNORE). Default 0. */
  enabled: number
  /**
   * Rewrite `objective_template` + `cron_expr` on every boot, so a code-owned
   * (here: seed-owned) prompt cannot go stale. Never touches `enabled`.
   */
  resync_template: boolean
}

/** One platform the dev-feedback bridge syncs with (shape of `DevFeedbackInstance`). */
export interface OperatorDevFeedbackSeed {
  workspace: string
  project: string
  agentContext: string
  baseUrlEnv: string
  defaultBaseUrl?: string
  pendingPath: string
  syncPath: string
  secretEnv: string
  bearerEnv?: string
  statusPushIncludesId: boolean
}

export interface OperatorSeed {
  workspace_repos: OperatorRepoSeed[]
  development_integrations: OperatorIntegrationSeed[]
  routines: OperatorRoutineSeed[]
  dev_feedback_instances: OperatorDevFeedbackSeed[]
}

export const EMPTY_OPERATOR_SEED: OperatorSeed = Object.freeze({
  workspace_repos: [],
  development_integrations: [],
  routines: [],
  dev_feedback_instances: [],
}) as OperatorSeed

const HERE = path.dirname(fileURLToPath(import.meta.url))
// dist/db/operator-seed.js and src/db/operator-seed.ts are both two levels below
// the server package root.
const SERVER_ROOT = path.resolve(HERE, '..', '..')
export const OPERATOR_SEED_FILE = path.join(SERVER_ROOT, 'seed.operator.json')
const OPERATOR_SEED_IN_CHECKOUT = path.join(CC_REPO_DIR, 'app', 'server', 'seed.operator.json')

/** The seed file to read, or null when there is none. */
export function resolveOperatorSeedPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.SEED_OPERATOR_PATH
  if (explicit !== undefined) {
    const v = explicit.trim()
    if (!v || v === 'none') return null
    return fs.existsSync(v) ? v : null
  }
  for (const c of [OPERATOR_SEED_FILE, OPERATOR_SEED_IN_CHECKOUT]) {
    if (fs.existsSync(c)) return c
  }
  return null
}

function expandTokens(value: unknown): unknown {
  if (typeof value === 'string') {
    if (!value.includes('${')) return value
    return value
      .replace(/\$\{PROJECTS_DIR\}/g, PROJECTS_DIR)
      .replace(/\$\{AI_WORKSPACE_DIR\}/g, AI_WORKSPACE_DIR)
  }
  if (Array.isArray(value)) return value.map(expandTokens)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = expandTokens(v)
    return out
  }
  return value
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** Validate a parsed seed. Rows missing a required field are dropped (with a warning). */
export function parseOperatorSeed(raw: unknown, source = 'operator seed'): OperatorSeed {
  const root = obj(raw)
  if (!root) {
    console.warn(`[db] ${source} is not a JSON object — ignoring it`)
    return { ...EMPTY_OPERATOR_SEED }
  }
  const dropped: string[] = []
  const workspace_repos: OperatorRepoSeed[] = []
  for (const r of list(root.workspace_repos).map(obj)) {
    if (!r || !str(r.workspace) || !str(r.name)) { dropped.push('workspace_repos'); continue }
    workspace_repos.push({
      workspace: str(r.workspace),
      name: str(r.name),
      github: str(r.github),
      repo_path: str(r.repo_path),
      stack: list(r.stack).filter((s): s is string => typeof s === 'string'),
    })
  }
  const development_integrations: OperatorIntegrationSeed[] = []
  for (const r of list(root.development_integrations).map(obj)) {
    const config = r ? obj(r.config) : null
    if (!r || !str(r.workspace) || !config) { dropped.push('development_integrations'); continue }
    development_integrations.push({ workspace: str(r.workspace), config, status: str(r.status) || 'connected' })
  }
  const routines: OperatorRoutineSeed[] = []
  for (const r of list(root.routines).map(obj)) {
    const template = r ? obj(r.template) : null
    if (!r || !str(r.name) || !str(r.cron_expr) || !template) { dropped.push('routines'); continue }
    routines.push({
      name: str(r.name),
      cron_expr: str(r.cron_expr),
      template,
      enabled: r.enabled === 1 || r.enabled === true ? 1 : 0,
      resync_template: r.resync_template === true,
    })
  }
  const dev_feedback_instances: OperatorDevFeedbackSeed[] = []
  for (const r of list(root.dev_feedback_instances).map(obj)) {
    if (
      !r || !str(r.workspace) || !str(r.project) || !str(r.baseUrlEnv) || !str(r.secretEnv)
      || !str(r.pendingPath) || !str(r.syncPath)
    ) { dropped.push('dev_feedback_instances'); continue }
    dev_feedback_instances.push({
      workspace: str(r.workspace),
      project: str(r.project),
      agentContext: str(r.agentContext) || 'cto',
      baseUrlEnv: str(r.baseUrlEnv),
      ...(str(r.defaultBaseUrl) ? { defaultBaseUrl: str(r.defaultBaseUrl) } : {}),
      pendingPath: str(r.pendingPath),
      syncPath: str(r.syncPath),
      secretEnv: str(r.secretEnv),
      ...(str(r.bearerEnv) ? { bearerEnv: str(r.bearerEnv) } : {}),
      statusPushIncludesId: r.statusPushIncludesId === true,
    })
  }
  if (dropped.length) console.warn(`[db] ${source}: skipped ${dropped.length} incomplete row(s) in ${[...new Set(dropped)].join(', ')}`)
  return { workspace_repos, development_integrations, routines, dev_feedback_instances }
}

/** Read the operator seed. Empty when there is no file or it is unreadable. */
export function loadOperatorSeed(env: NodeJS.ProcessEnv = process.env): OperatorSeed {
  const file = resolveOperatorSeedPath(env)
  if (!file) return { ...EMPTY_OPERATOR_SEED }
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
  } catch (err) {
    console.warn(`[db] operator seed ${file} is unreadable/invalid JSON — ignoring it:`, (err as Error).message)
    return { ...EMPTY_OPERATOR_SEED }
  }
  return parseOperatorSeed(expandTokens(parsed), `operator seed ${file}`)
}
