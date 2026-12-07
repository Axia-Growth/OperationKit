/**
 * Antigravity engine (obj 901948): Gemini 4 Neon on a Google AI Ultra / Pro
 * SUBSCRIPTION, run through Google's official Antigravity CLI (`agy`).
 *
 * Same shape as the Codex / Grok engines: a seat is one person's Google account
 * signed in to `agy` inside that seat's own HOME, and a card session runs
 * `agy -p …` with HOME = the seat (tmux) or the seat's `~/.gemini` bind-mounted
 * into the jail. There is NO API-key path here:
 *   - GEMINI_API_KEY / GOOGLE_API_KEY are unset in the session wrapper (as for
 *     every engine) and in the sign-in command;
 *   - a seat whose `~/.gemini/antigravity-cli/settings.json` selects
 *     `"modelProvider": "gemini"` (agy's API-key mode) is NOT usable;
 *   - nothing here talks to LiteLLM, AI Studio or Vertex.
 *
 * Facts below were read from agy 1.5.20 itself (`agy --help`, a signed-out run,
 * the sign-in screen), not guessed:
 *   - flags: `-p/--print <prompt>`, `--output-format stream-json`, `--model`,
 *     `--effort low|medium|high|xhigh|max`, `--conversation <id>` (resume),
 *     `--dangerously-skip-permissions`, `--disable-slash-commands`,
 *     `--print-timeout`, `--add-dir`. There is no max-turns flag.
 *   - signed-out interactive start: "Select login method: > 1. Google OAuth /
 *     2. Use a Google Cloud project"; Enter on Google OAuth prints an
 *     accounts.google.com URL (redirect https://antigravity.google/oauth-callback)
 *     and "paste the authorization code below". The owner opens the URL, signs
 *     in with the subscription account and pastes the code back — the same
 *     paste-the-code shape as the Claude sign-in.
 *   - with no D-Bus session bus agy logs "Using file-based token storage", so
 *     the token is a FILE under the seat's `~/.gemini`. We force that path.
 *   - stream-json ends with `{"event":"result","result":{conversation_id,
 *     status,response,error,num_turns,usage:{input_tokens,output_tokens,…}}}`.
 */
import fs from 'fs'
import path from 'path'

export const ANTIGRAVITY_ENGINE = 'antigravity' as const
/** Login dir inside a seat HOME (and its bind target inside a jail). */
export const ANTIGRAVITY_LOGIN_DIRNAME = '.gemini'
/** Where agy's own state + settings live inside the login dir. */
export const ANTIGRAVITY_CLI_SUBDIR = 'antigravity-cli'
/** The file agy writes its OAuth token to under file-based storage (community-reported name; we also scan). */
export const ANTIGRAVITY_DEFAULT_TOKEN_NAME = 'antigravity-oauth-token'
/** Model a card falls back to only when it names no Antigravity model at all. */
export const ANTIGRAVITY_DEFAULT_MODEL = 'gemini-4-neon-high'

/** Effort levels agy 1.5.20 lists for `--effort`. */
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type AgyEffort = typeof AGY_EFFORTS[number]

/** Seed rows live in the import-free `lib/antigravity-catalog.ts` (obj 902473); re-exported here. */
export { ANTIGRAVITY_SEED_MODELS } from '../lib/antigravity-catalog.js'

/**
 * Env every agy process gets (sign-in and sessions): no self-update mid-run,
 * file token storage (no keyring in a container), and the API-key / ADC /
 * Vertex switches cleared so the subscription login is the only way in.
 */
export const ANTIGRAVITY_SESSION_ENV: Readonly<Record<string, string>> = {
  AGY_CLI_DISABLE_AUTO_UPDATE: '1',
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true',
  GEMINI_FORCE_FILE_STORAGE: 'true',
}
/** Names stripped before agy runs: any of these would switch it off the subscription. */
export const ANTIGRAVITY_NON_SUBSCRIPTION_ENV = [
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
] as const

/**
 * Removed from a card session's env (even when a workspace secret of that name
 * exists): each would move agy off the subscription onto an API key, ADC or a
 * different endpoint. GOOGLE_API_KEY is not read by agy, so a workspace's own
 * Google key stays available to the card's ordinary work.
 */
export const ANTIGRAVITY_SESSION_STRIP_ENV = ['GEMINI_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GEMINI_BASE_URL'] as const

/** Make a session env subscription-only for agy (mutates and returns it). */
export function applyAntigravitySessionEnv(env: Record<string, string>): Record<string, string> {
  for (const k of ANTIGRAVITY_SESSION_STRIP_ENV) delete env[k]
  Object.assign(env, ANTIGRAVITY_SESSION_ENV)
  return env
}

export function antigravityLoginDir(homeDir: string): string {
  return path.join(homeDir, ANTIGRAVITY_LOGIN_DIRNAME)
}

/**
 * The seat's OAuth token file, or the expected default path when none exists
 * yet. agy's exact file name is not documented, so we look for an `*oauth*token*`
 * file in the login dir and its antigravity-cli subdir (never following
 * symlinks, never reading contents here).
 */
export function antigravityTokenFile(homeDir: string): string {
  const root = antigravityLoginDir(homeDir)
  for (const dir of [path.join(root, ANTIGRAVITY_CLI_SUBDIR), root]) {
    let names: string[] = []
    try { names = fs.readdirSync(dir) } catch { continue }
    const hit = names
      .filter(n => /oauth[-_.]?token/i.test(n) && !/\.(?:lock|tmp|bak)$/i.test(n))
      .sort((a, b) => (a === ANTIGRAVITY_DEFAULT_TOKEN_NAME ? -1 : b === ANTIGRAVITY_DEFAULT_TOKEN_NAME ? 1 : a.localeCompare(b)))
      .find(n => {
        try { const st = fs.lstatSync(path.join(dir, n)); return st.isFile() && st.size > 8 } catch { return false }
      })
    if (hit) return path.join(dir, hit)
  }
  return path.join(root, ANTIGRAVITY_CLI_SUBDIR, ANTIGRAVITY_DEFAULT_TOKEN_NAME)
}

/** agy's API-key mode (`"modelProvider": "gemini"`). A seat in that mode is refused: no API path for cards. */
export function antigravityApiKeyMode(homeDir: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(antigravityLoginDir(homeDir), ANTIGRAVITY_CLI_SUBDIR, 'settings.json'), 'utf-8')
    const parsed = JSON.parse(raw) as { modelProvider?: unknown }
    return typeof parsed.modelProvider === 'string' && parsed.modelProvider.trim().toLowerCase() === 'gemini'
  } catch {
    return false
  }
}

/** Is a subscription sign-in present in this seat HOME? (token file, not API-key mode) */
export function antigravityAuthAvailable(homeDir: string): boolean {
  if (antigravityApiKeyMode(homeDir)) return false
  try {
    const st = fs.lstatSync(antigravityTokenFile(homeDir))
    return st.isFile() && st.size > 8
  } catch {
    return false
  }
}

// ── Sign-in (Settings → Seats → Google AI Ultra → Sign in) ──────────────────

/** Shell-safe check for a seat HOME before it is put on a command line. */
export function shellSafePath(p: string): boolean {
  return /^[A-Za-z0-9/_.-]+$/.test(p)
}

/**
 * The tmux command that runs agy's own sign-in in the seat's HOME, as ccuser.
 * `env -u` strips every non-subscription switch; DBUS is pointed nowhere so
 * agy uses file token storage inside the seat HOME (never a host keyring).
 * TZ=UTC works around agy's reported file-token clock-skew bug (agy issue #53).
 */
export function antigravityLoginCommand(homeDir: string): string {
  if (!shellSafePath(homeDir)) throw new Error('seat home path is not shell-safe')
  const unset = ANTIGRAVITY_NON_SUBSCRIPTION_ENV.map(n => `-u ${n}`).join(' ')
  const set = Object.entries(ANTIGRAVITY_SESSION_ENV).map(([k, v]) => `${k}=${v}`).join(' ')
  return `runuser -u ccuser -- env ${unset} HOME=${homeDir} PATH=/usr/local/bin:/usr/bin:/bin TERM=xterm-256color TZ=UTC DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent ${set} agy`
}

export type AgyLoginScreen =
  | { state: 'menu' }
  | { state: 'url'; url: string }
  | { state: 'error'; message: string }
  | { state: 'unknown' }

// eslint-disable-next-line no-control-regex -- intentional: strips ANSI escapes
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g
const URL_CHARS_RE = /^[A-Za-z0-9%&=._~:/?#+\-@!$'()*,;[\]]+$/

/**
 * Read agy's sign-in screen from a tmux pane capture. The OAuth URL is longer
 * than the pane is wide and the TUI draws it as several separate lines, so the
 * URL is re-joined from consecutive lines that contain nothing but URL
 * characters.
 */
export function parseAgyLoginScreen(pane: string): AgyLoginScreen {
  const cleaned = pane.replace(ANSI_RE, '').replace(/\r/g, '')
  const lines = cleaned.split('\n')
  // Every https:// link on the screen is a candidate; one counts only when it
  // parses and its hostname IS accounts.google.com (no substring test on the
  // host, CodeQL js/incomplete-url-substring-sanitization, obj 902001).
  for (let start = 0; start < lines.length; start++) {
    const at = lines[start].indexOf('https://')
    if (at === -1) continue
    const first = lines[start].slice(at).trim()
    let url = first.split(/\s/)[0]
    // Only keep joining while the line we just took ran to its end (wrapped).
    if (url === first) {
      for (let i = start + 1; i < lines.length; i++) {
        const t = lines[i].trim()
        if (!t || !URL_CHARS_RE.test(t)) break
        url += t
      }
    }
    url = url.replace(/[.,;)\]]+$/, '')
    try {
      const u = new URL(url)
      if (u.protocol === 'https:' && u.hostname === 'accounts.google.com' && u.searchParams.get('client_id') && u.searchParams.get('redirect_uri')) {
        return { state: 'url', url }
      }
    } catch { /* partial capture or another link — keep looking */ }
  }
  const err = cleaned.match(/(invalid_grant|invalid authorization code|code (?:has )?expired|failed to exchange[^\n]*|authentication failed[^\n]*)/i)
  if (err) return { state: 'error', message: err[1].trim().slice(0, 200) }
  if (/Select login method/i.test(cleaned) && /Google OAuth/i.test(cleaned)) return { state: 'menu' }
  return { state: 'unknown' }
}

/**
 * A pasted Google authorization code. Codes are opaque (`4/0A…`), so only the
 * shape is checked: printable, no whitespace or shell/tmux control characters,
 * bounded length. tmux receives it with `send-keys -l` (literal), never a shell.
 */
export function cleanAuthorizationCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let v = raw.trim()
  // People paste the whole callback URL; take its `code` parameter.
  if (/^https?:\/\//i.test(v)) {
    try { v = new URL(v).searchParams.get('code') || '' } catch { return null }
  }
  if (!v || v.length > 512) return null
  if (!/^[A-Za-z0-9/_.~+=-]+$/.test(v)) return null
  return v
}

// ── Models ──────────────────────────────────────────────────────────────────

/** `-low` … `-max` at the end of a model slug (agy encodes effort in the slug, e.g. gemini-3.8-flash-high). */
export function effortFromModelId(id: string): AgyEffort | null {
  const m = id.match(/-(low|medium|high|xhigh|max)$/i)
  return m ? (m[1].toLowerCase() as AgyEffort) : null
}

/** "gemini-4-neon-high" → "Gemini 4 Neon (high)". */
export function antigravityModelLabel(id: string): string {
  const effort = effortFromModelId(id)
  const base = effort ? id.slice(0, -(effort.length + 1)) : id
  const words = base.split('-').filter(Boolean).map(w => (/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
  return effort ? `${words.join(' ')} (${effort})` : words.join(' ')
}

/** Model slugs from `agy models` output (one per line, possibly with a marker or description). */
export function parseAgyModels(output: string): string[] {
  const out: string[] = []
  for (const raw of output.replace(ANSI_RE, '').split('\n')) {
    const m = raw.match(/\b(gemini-[a-z0-9][a-z0-9.\-]*[a-z0-9])\b/i)
    if (!m) continue
    const id = m[1].toLowerCase()
    if (id.length <= 80 && !out.includes(id)) out.push(id)
  }
  return out
}

/** Is this an Antigravity-looking id (for a follow-up on a card whose registry row is gone)? */
export function looksLikeAntigravityModel(id: string): boolean {
  return /^gemini-\d/i.test(id) && /neon/i.test(id)
}

// ── Spawn ───────────────────────────────────────────────────────────────────

/** Longest prompt passed inline to `-p` (one argv string is capped at 128 KiB by Linux). */
export const AGY_INLINE_PROMPT_MAX_BYTES = 96_000

/** agy has no turn cap; this is its hard stop per spawn (env CC_ANTIGRAVITY_PRINT_TIMEOUT overrides). */
export function antigravityPrintTimeout(env: NodeJS.ProcessEnv = process.env): string {
  const v = (env.CC_ANTIGRAVITY_PRINT_TIMEOUT || '').trim()
  return /^\d+(?:s|m|h)$/.test(v) ? v : '6h'
}

/** Card effort tier → agy `--effort` (used only when the model slug does not carry one). */
export function agyEffortFor(effortLevel: string): AgyEffort {
  if (effortLevel === 'max') return 'max'
  if (effortLevel === 'high') return 'high'
  if (effortLevel === 'low') return 'low'
  return 'medium'
}

/**
 * The agy command WITHOUT the prompt (the wrapper adds `-p=…`, see
 * antigravityRunLine). Resume is `--conversation <id>` (agy's own id from the
 * result event). The model slug is passed as-is; `--effort` only when the slug
 * has no effort suffix. Slash commands are off so text in a brief can never
 * expand into an agy command.
 */
export function buildAntigravityCommand(opts: {
  model?: string
  effortLevel: string
  resumeSessionId?: string
  maxOutputTokens?: number
  printTimeout?: string
}): string {
  const model = opts.model && opts.model !== 'antigravity' ? opts.model : ANTIGRAVITY_DEFAULT_MODEL
  const modelFlag = ` --model ${JSON.stringify(model)}`
  const effortFlag = effortFromModelId(model) ? '' : ` --effort ${agyEffortFor(opts.effortLevel)}`
  const resumeFlag = opts.resumeSessionId ? ` --conversation ${JSON.stringify(opts.resumeSessionId)}` : ''
  const timeout = ` --print-timeout ${opts.printTimeout || antigravityPrintTimeout()}`
  const tokens = opts.maxOutputTokens && opts.maxOutputTokens > 0 ? `AGY_CLI_MODEL_MAX_OUTPUT_TOKENS=${Math.floor(opts.maxOutputTokens)} ` : ''
  return `${tokens}TZ=UTC agy --output-format stream-json --dangerously-skip-permissions --disable-slash-commands${timeout}${modelFlag}${effortFlag}${resumeFlag}`
}

/**
 * The wrapper line that runs agy. A brief up to AGY_INLINE_PROMPT_MAX_BYTES goes
 * inline as `-p=<text>`; a longer one would overflow one argv string, so agy is
 * told to read the brief file instead (its directory is added with --add-dir).
 */
export function antigravityRunLine(cmd: string, promptFile: string, sink: string, stderrSink: string): string {
  const pf = JSON.stringify(promptFile)
  const dir = JSON.stringify(path.dirname(promptFile))
  const pointer = JSON.stringify(
    `Your complete task brief is in the file ${promptFile}. Read that whole file first, then do exactly what it says. It is your only instruction.`,
  )
  return [
    `if [ "$(wc -c < ${pf})" -le ${AGY_INLINE_PROMPT_MAX_BYTES} ]; then`,
    `  ${cmd} -p="$(cat ${pf})" ${sink}${stderrSink}`,
    'else',
    `  ${cmd} --add-dir ${dir} -p=${pointer} ${sink}${stderrSink}`,
    'fi',
  ].join('\n')
}

// ── Output + failures ───────────────────────────────────────────────────────

export interface AgyResult {
  conversation_id: string
  status: string
  response: string
  error: string
  num_turns: number
  duration_seconds: number
  input_tokens: number
  output_tokens: number
  thinking_tokens: number
  cache_read_tokens: number
}

/** The terminal `{"event":"result",…}` line, or null for any other line. */
export function parseAgyResult(event: unknown): AgyResult | null {
  const e = event as { event?: unknown; result?: Record<string, unknown> } | null
  if (!e || e.event !== 'result' || !e.result || typeof e.result !== 'object') return null
  const r = e.result
  const usage = (r.usage && typeof r.usage === 'object' ? r.usage : {}) as Record<string, unknown>
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  return {
    conversation_id: typeof r.conversation_id === 'string' ? r.conversation_id : '',
    status: typeof r.status === 'string' ? r.status : '',
    response: typeof r.response === 'string' ? r.response : '',
    error: typeof r.error === 'string' ? r.error : '',
    num_turns: num(r.num_turns),
    duration_seconds: num(r.duration_seconds),
    input_tokens: num(usage.input_tokens),
    output_tokens: num(usage.output_tokens),
    thinking_tokens: num(usage.thinking_tokens),
    cache_read_tokens: num(usage.cache_read_tokens),
  }
}

/** True for any Antigravity stream-json line (`{"event":"…"}`, no Claude `type`). */
export function isAgyEvent(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false
  const e = event as Record<string, unknown>
  return typeof e.event === 'string' && e.event.length > 0 && e.type === undefined
}

/** True for a successful Antigravity terminal result (`{"event":"result","result":{"status":"SUCCESS",…}}`). */
export function isAgyResultEvent(event: unknown): boolean {
  const r = parseAgyResult(event)
  return r !== null && r.status === 'SUCCESS'
}

/** Model slug from an Antigravity `{"event":"init",…}` line, or null. */
export function parseAgyInitModel(event: unknown): string | null {
  const e = event as { event?: unknown; type?: unknown; model?: unknown; init?: { model?: unknown } } | null
  if (!e || e.event !== 'init' || e.type !== undefined) return null
  const model =
    (typeof e.init?.model === 'string' && e.init.model) ||
    (typeof e.model === 'string' && e.model) ||
    ''
  return model.trim() || null
}

export interface AgyStepToolCall {
  conversationId: string
  stepIndex: number | null
  state: string
  toolName: string
  parameters: Record<string, unknown>
}

/**
 * Tool step from an Antigravity `{"event":"step_update","step_update":{"step_type":"tool",…}}` line,
 * or null for non-tool / non-step_update lines.
 */
export function agyStepToolCall(event: unknown): AgyStepToolCall | null {
  const e = event as {
    event?: unknown
    type?: unknown
    conversation_id?: unknown
    step_update?: Record<string, unknown>
  } | null
  if (!e || e.event !== 'step_update' || e.type !== undefined || !e.step_update || typeof e.step_update !== 'object') {
    return null
  }
  const su = e.step_update
  if (su.step_type !== 'tool') return null
  const toolInfo = (su.tool_info && typeof su.tool_info === 'object' ? su.tool_info : {}) as Record<string, unknown>
  const toolName =
    (typeof su.tool_name === 'string' && su.tool_name) ||
    (typeof toolInfo.name === 'string' && toolInfo.name) ||
    ''
  if (!toolName) return null
  const conversationId =
    (typeof su.conversation_id === 'string' && su.conversation_id) ||
    (typeof e.conversation_id === 'string' && e.conversation_id) ||
    ''
  const stepIndex = typeof su.step_index === 'number' && Number.isFinite(su.step_index) ? su.step_index : null
  const parameters =
    toolInfo.parameters && typeof toolInfo.parameters === 'object'
      ? (toolInfo.parameters as Record<string, unknown>)
      : {}
  return {
    conversationId,
    stepIndex,
    state: typeof su.state === 'string' ? su.state : '',
    toolName,
    parameters,
  }
}

/** Extract the file path parameter from an agy tool's parameters object, or ''. */
export function agyToolPathParam(params: Record<string, unknown>): string {
  for (const key of ['Path', 'path', 'TargetFile', 'target_file', 'AbsolutePath', 'absolute_path', 'file_path', 'FilePath', 'notebook_path']) {
    const v = params[key]
    if (typeof v === 'string' && v.trim()) return v
  }
  return ''
}

export interface AgyUsage {
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cacheReadTokens: number
  /** input + output + thinking + cache_read (aligned with Claude path counting cache reads). */
  totalTokens: number
}

/** Token usage from an Antigravity `{"event":"result",…}` line, or null. */
export function agyUsage(event: unknown): AgyUsage | null {
  const r = parseAgyResult(event)
  if (!r) return null
  return {
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    thinkingTokens: r.thinking_tokens,
    cacheReadTokens: r.cache_read_tokens,
    totalTokens: r.input_tokens + r.output_tokens + r.thinking_tokens + r.cache_read_tokens,
  }
}

/**
 * Per-turn dedup key for feeding an agy result into ResultCostTracker:
 * uses `event.uuid` when present, otherwise a deterministic key scoped by
 * `initSeq` so a duplicated result line within the same run adds nothing
 * while a subsequent turn still counts.
 */
export function agyResultDedupKey(event: Record<string, unknown>, parsed: AgyResult, initSeq: number): string {
  if (typeof event.uuid === 'string' && event.uuid) return event.uuid
  return [
    'agy',
    initSeq,
    parsed.conversation_id,
    parsed.status,
    parsed.duration_seconds,
    parsed.num_turns,
    parsed.input_tokens,
    parsed.output_tokens,
    parsed.thinking_tokens,
    parsed.cache_read_tokens,
    parsed.response,
    parsed.error,
  ].join('|')
}

/**
 * An errored agy result, reshaped as the Claude-style errored result event the
 * session-death scan already understands (rate limit / auth / location parks).
 * Any other line is returned unchanged.
 */
export function normalizeAgyEventForDeathScan<T>(event: T): T {
  const r = parseAgyResult(event)
  if (!r || r.status === 'SUCCESS') return event
  return { type: 'result', subtype: 'error', is_error: true, error: r.error || `Antigravity run ended (${r.status || 'unknown status'})` } as T
}

/** Google's "your country / region is not supported" family. */
export const AGY_LOCATION_UNSUPPORTED_RE =
  /user location is not supported|location is not supported for the api use|not (?:available|supported) in your (?:country|region|location)|unsupported (?:country|region|location)/i
/** Google quota / usage caps (gRPC RESOURCE_EXHAUSTED). */
export const AGY_QUOTA_RE = /RESOURCE_EXHAUSTED|quota (?:exhausted|reached|has been exceeded)|exceeded your (?:current )?quota/i
/** agy signed-out / dead-token wording. */
export const AGY_SIGNED_OUT_RE = /You are not logged into Antigravity|authentication required\. Run 'agy' to log in/i
