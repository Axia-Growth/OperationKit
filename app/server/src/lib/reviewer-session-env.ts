/**
 * The AI reviewer's session env holds no service secrets and no store
 * connection strings (obj 901974, audit findings C12 / C13).
 *
 * A reviewer reads a diff, runs tests and drives a browser. It never needs a
 * vendor API key, a workspace key or a database URL, but it used to get every
 * one of them: `buildSpawnEnv` merged the whole Secrets store into its env, and
 * in tmux mode the wrapper also inherited the tmux server's env (which carries
 * every store key the Node process hydrated at boot). Reviewers searched env for
 * credentials and printed database URLs and workspace keys into transcripts.
 *
 * Three walls, all driven from this module:
 *   1. `buildSpawnEnv` (sessionKind 'reviewer') asks the store for the connector
 *      names only (so a store GH_TOKEN still switches the GitHub broker on, then
 *      is stripped as before) and runs `stripReviewerServiceSecrets` last.
 *   2. `spawnInTmux` (`reviewerEnv: true`) writes `reviewerUnsetLines` into the
 *      wrapper BEFORE its exports: every Secrets-store name, plus every inherited
 *      name that looks like a secret or a connection string, is unset. The
 *      wrapper's own exports come after, so what the reviewer is meant to hold
 *      (its card token, its seat sign-in, TESTCRED_*) is put back.
 *   3. Jail mode: the jail's `--env-file` is rendered from the already-stripped
 *      env, and a jail does not inherit the tmux server env.
 *
 * Names only: nothing here reads, logs or returns a secret value.
 * Kept dependency-free so the spawn env, the tmux wrapper and tests share it.
 */

/** Name shapes of a store connection string (database / cache / queue URL). */
const CONNECTION_STRING_PATTERNS: readonly RegExp[] = [
  /DATABASE/,
  /(^|_)DB(_|$)/,
  /(^|_)DSN$/,
  /CONN(ECTION)?_?STR(ING)?/,
  /^PG[A-Z]*$/,
  /^POSTGRES/,
  /(^|_)(REDIS|MONGO|MONGODB|MYSQL|POSTGRESQL|AMQP|RABBITMQ|KAFKA|NATS|ELASTICSEARCH|CLICKHOUSE|TURSO|LIBSQL|NEON)(_[A-Z0-9]+)*_(URL|URI|HOST)$/,
]

/** Name shapes of a service secret (keys, tokens, passwords, signing secrets). */
const SERVICE_SECRET_PATTERNS: readonly RegExp[] = [
  /SECRET/,
  /PASSWORD|PASSWD|(^|_)PASS$/,
  /TOKEN/,
  /(^|_)API_?KEY/,
  /(^|_)KEYS?(_|$)/,
  /PRIVATE/,
  /CREDENTIAL/,
  /(^|_)(PAT|PIT)$/,
  /SERVICE_ROLE/,
  /(^|_)SALT$/,
  /(^|_)AUTH$/,
  /COOKIE/,
  /SIGNING/,
]

/**
 * Names the reviewer is MEANT to hold even though they look like secrets:
 * its own card-scoped token (KB read + brokers), the seat sign-in the CLI runs
 * on, markers whose value is a flag or a path, and the broker's git config.
 */
const REVIEWER_KEEP_ENV: ReadonlySet<string> = new Set([
  'CC_SESSION_TOKEN',
  'CC_STRIP_SIGNING_SECRETS',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'WORKSPACE_MCP_CREDENTIALS_DIR',
])
const REVIEWER_KEEP_PREFIXES: readonly string[] = [
  // Per-project NON-PROD test login the reviewer exists to use (docs/testing/test-credentials.md).
  'TESTCRED_',
  // GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n>: the broker's credential-helper wiring, no secret.
  'GIT_CONFIG_',
]

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** True for a name that looks like a store connection string. Case-insensitive. */
export function isConnectionStringEnvKey(name: string): boolean {
  const k = String(name).toUpperCase()
  return CONNECTION_STRING_PATTERNS.some(re => re.test(k))
}

/** True for a name that looks like a service secret. Case-insensitive. */
export function isServiceSecretEnvKey(name: string): boolean {
  const k = String(name).toUpperCase()
  return SERVICE_SECRET_PATTERNS.some(re => re.test(k))
}

/** True for a name the reviewer keeps despite its shape. */
export function isReviewerKeptEnvKey(name: string): boolean {
  const k = String(name).toUpperCase()
  return REVIEWER_KEEP_ENV.has(k) || REVIEWER_KEEP_PREFIXES.some(p => k.startsWith(p))
}

/** True when a reviewer session must not hold `name`. */
export function isReviewerWithheldEnvKey(name: string): boolean {
  if (isReviewerKeptEnvKey(name)) return false
  return isServiceSecretEnvKey(name) || isConnectionStringEnvKey(name)
}

/**
 * Remove every service secret and connection string from a reviewer env bag, in
 * place. An EMPTY value carries nothing and is kept: `SUPABASE_ACCESS_TOKEN=''`
 * is how the spawn env blanks an inherited copy. `storeNames` are the Secrets
 * store's key names; any of them is removed whatever its shape (a store key
 * named `GHL_API` or `BOOKING_DOMAIN` is still the store's to hand out, not the
 * reviewer's). Returns the names removed, sorted.
 */
export function stripReviewerServiceSecrets(
  env: Record<string, string | undefined>,
  storeNames: Iterable<string> = [],
): string[] {
  const store = new Set(Array.from(storeNames, n => String(n).toUpperCase()))
  const removed: string[] = []
  for (const k of Object.keys(env)) {
    if (isReviewerKeptEnvKey(k)) continue
    const v = env[k]
    if (v === undefined || v === '') continue
    if (store.has(k.toUpperCase()) || isReviewerWithheldEnvKey(k)) {
      delete env[k]
      removed.push(k)
    }
  }
  return removed.sort()
}

/**
 * Bash for a tmux reviewer wrapper, placed BEFORE its exports: unset every
 * Secrets-store name, then every inherited variable whose name looks like a
 * secret or a connection string (kept names such as an inherited seat sign-in
 * are skipped). The wrapper exports its own env afterwards, so
 * kept names come back from there and never from the tmux server env.
 */
export function reviewerUnsetLines(storeNames: Iterable<string> = []): string {
  const names = Array.from(new Set(Array.from(storeNames, String)))
    .filter(n => ENV_NAME.test(n) && !isReviewerKeptEnvKey(n))
    .sort()
  const lines = [
    '# obj 901974: the AI reviewer holds no service secret or store connection string.',
    '# The tmux server env carries every key the server loaded at boot; drop them.',
  ]
  // Chunked so one line never grows past a few KB on a store with hundreds of keys.
  for (let i = 0; i < names.length; i += 50) lines.push(`unset ${names.slice(i, i + 50).join(' ')}`)
  const keepCase = [...REVIEWER_KEEP_ENV, ...REVIEWER_KEEP_PREFIXES.map(p => `${p}*`)].join('|')
  const secretCase = SHELL_SECRET_GLOBS.join('|')
  lines.push(
    `for __cc_v in $(compgen -e); do __cc_u="\${__cc_v^^}"; case "$__cc_u" in ${keepCase}) ;; ${secretCase}) unset "$__cc_v" ;; esac; done; unset __cc_v __cc_u`,
  )
  return lines.join('\n')
}

/**
 * Shell globs (matched against the UPPERCASED name) that mirror the patterns
 * above for the wrapper's inherited-env sweep. Deliberately at least as broad:
 * a name swept here and still meant for the reviewer is re-exported after.
 * `reviewer-session-env.test.ts` checks every regex example is also swept.
 */
export const SHELL_SECRET_GLOBS: readonly string[] = [
  '*DATABASE*', 'DB_*', '*_DB', '*_DB_*', '*_DSN', 'DSN',
  '*CONN_STR*', '*CONNSTR*', '*CONNECTION_STR*', '*CONNECTIONSTR*', 'PG*', 'POSTGRES*',
  '*REDIS*_URL', '*REDIS*_URI', '*REDIS*_HOST', '*MONGO*_URL', '*MONGO*_URI', '*MONGO*_HOST',
  '*MYSQL*_URL', '*MYSQL*_URI', '*MYSQL*_HOST', '*AMQP*_URL', '*RABBITMQ*_URL', '*KAFKA*_URL',
  '*NATS*_URL', '*ELASTICSEARCH*_URL', '*CLICKHOUSE*_URL', '*TURSO*_URL', '*LIBSQL*_URL', '*NEON*_URL',
  '*SECRET*', '*PASSWORD*', '*PASSWD*', '*_PASS', 'PASS', '*TOKEN*',
  'API_KEY*', '*_API_KEY*', 'APIKEY*', '*_APIKEY*',
  'KEY', 'KEYS', 'KEY_*', 'KEYS_*', '*_KEY', '*_KEYS', '*_KEY_*', '*_KEYS_*',
  '*PRIVATE*', '*CREDENTIAL*', '*_PAT', 'PAT', '*_PIT', 'PIT', '*SERVICE_ROLE*',
  '*_SALT', 'SALT', '*_AUTH', 'AUTH', '*COOKIE*', '*SIGNING*',
]
