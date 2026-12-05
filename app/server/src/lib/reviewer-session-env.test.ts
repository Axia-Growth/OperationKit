import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import {
  isConnectionStringEnvKey,
  isReviewerKeptEnvKey,
  isReviewerWithheldEnvKey,
  isServiceSecretEnvKey,
  reviewerUnsetLines,
  stripReviewerServiceSecrets,
} from './reviewer-session-env.js'

// obj 901974 (audit C12 / C13): the AI reviewer's env holds no service secret
// and no store connection string. Every value below is a FAKE made up for the
// test; the assertions check names and that these fakes never survive.

const CONNECTION_STRINGS = [
  'DATABASE_URL', 'DATABASE_PUBLIC_URL', 'DATABASE_URL_DIRECT', 'CALCOM_DATABASE_URL',
  'SUPABASE_DB_URL', 'DB_URL', 'APP_DB_PASSWORD', 'SENTRY_DSN', 'MONGO_CONNECTION_STRING',
  'PGPASSWORD', 'PGHOST', 'POSTGRES_URL', 'POSTGRES_PRISMA_URL', 'REDIS_URL', 'UPSTASH_REDIS_REST_URL',
  'MONGODB_URI', 'MYSQL_URL', 'CLOUDAMQP_AMQP_URL', 'NEON_DATABASE_URL',
]
const SERVICE_SECRETS = [
  'STRIPE_SECRET_KEY', 'EB_KEY_ACME', 'ACME_EB_WORKSPACE_KEY', 'EMAILBISON_WS50_WORKSPACE_TOKEN',
  'INBOXES_SUPABASE_SERVICE_ROLE_KEY', 'APIFY_API_TOKEN', 'OPENAI_API_KEY', 'GHL_PIT', 'GITHUB_PAT',
  'GMAIL_APP_PASSWORD', 'JWT_SECRET', 'CRON_SECRET', 'NEXT_SERVER_ACTIONS_ENCRYPTION_KEY',
  'CALCOM_PLATFORM_CLIENT_SECRET', 'DEPLOY_DO_SSH_KEY', 'GCP_PRIVATE_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
  'BASIC_AUTH', 'SESSION_COOKIE', 'WEBHOOK_SIGNING_KEY', 'PASSWORD_SALT', 'CRISP_KEY', 'APIKEY',
  'INTERNAL_API_SECRET', 'OBJECTIVES_API_TOKEN', 'SUPABASE_ACCESS_TOKEN',
]
const ORDINARY = [
  'HOME', 'PATH', 'USER', 'TERM', 'LANG', 'GIT_SSH_COMMAND', 'GH_CONFIG_DIR', 'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL', 'GIT_IDENTITY', 'CC_ACTING_USER_ID', 'CC_OBJECTIVE_ID', 'CC_GITHUB_BROKER',
  'CC_GOOGLE_BROKER', 'CC_WORKSPACE_MCP_SERVERS', 'CC_CONNECTOR_BROKER_URL', 'GOOGLE_WORKSPACE_CONNECTION',
  'USER_GOOGLE_EMAIL', 'CC_WORKTREE_ROOT', 'PROJECTS_DIR', 'NODE_ENV', 'PLAYWRIGHT_BROWSERS_PATH',
  'CC_BROWSER_LAUNCHER', 'CC_CARD_BROWSER_REFUSED', 'MONKEY_URL', 'KEYBOARD_LAYOUT',
]
const KEPT = [
  'CC_SESSION_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CC_STRIP_SIGNING_SECRETS', 'WORKSPACE_MCP_CREDENTIALS_DIR',
  'TESTCRED_LOGIN_URL', 'TESTCRED_E2E_PASS', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_1', 'GIT_CONFIG_COUNT',
]

const fake = (name: string) => `fake-${name.toLowerCase()}-value-901974`

describe('name rules', () => {
  it('connection strings are recognised', () => {
    for (const n of CONNECTION_STRINGS) expect(isReviewerWithheldEnvKey(n), n).toBe(true)
    expect(isConnectionStringEnvKey('DATABASE_URL')).toBe(true)
    expect(isConnectionStringEnvKey('database_url')).toBe(true)
  })

  it('service secrets, workspace keys and tokens are recognised', () => {
    for (const n of SERVICE_SECRETS) expect(isReviewerWithheldEnvKey(n), n).toBe(true)
    expect(isServiceSecretEnvKey('eb_key_glba')).toBe(true)
  })

  it('ordinary names are left alone', () => {
    for (const n of ORDINARY) expect(isReviewerWithheldEnvKey(n), n).toBe(false)
  })

  it('what the reviewer runs on is kept even though it looks like a secret', () => {
    for (const n of KEPT) {
      expect(isReviewerKeptEnvKey(n), n).toBe(true)
      expect(isReviewerWithheldEnvKey(n), n).toBe(false)
    }
  })
})

describe('stripReviewerServiceSecrets', () => {
  it('removes every secret / connection string and every store name, keeps the rest', () => {
    const env: Record<string, string> = {}
    for (const n of [...CONNECTION_STRINGS, ...SERVICE_SECRETS, ...ORDINARY, ...KEPT]) env[n] = fake(n)
    // Store keys whose NAME does not look secret are still the store's, not the reviewer's.
    env.GHL_API = fake('GHL_API')
    env.BOOKING_DOMAIN = fake('BOOKING_DOMAIN')
    const removed = stripReviewerServiceSecrets(env, ['GHL_API', 'booking_domain', 'CC_SESSION_TOKEN'])
    expect(removed).toEqual([...CONNECTION_STRINGS, ...SERVICE_SECRETS, 'GHL_API', 'BOOKING_DOMAIN'].sort())
    expect(Object.keys(env).sort()).toEqual([...ORDINARY, ...KEPT].sort())
    const all = JSON.stringify(env)
    for (const n of [...CONNECTION_STRINGS, ...SERVICE_SECRETS, 'GHL_API', 'BOOKING_DOMAIN']) expect(all).not.toContain(fake(n))
  })

  it('an empty value is kept (it blanks an inherited copy and carries nothing)', () => {
    const env = { SUPABASE_ACCESS_TOKEN: '', DATABASE_URL: fake('DATABASE_URL') }
    expect(stripReviewerServiceSecrets(env)).toEqual(['DATABASE_URL'])
    expect(env).toEqual({ SUPABASE_ACCESS_TOKEN: '' })
  })
})

describe('reviewerUnsetLines — run in a real bash with a leaky inherited env', () => {
  function survivors(storeNames: string[], inherited: Record<string, string>): Record<string, string> {
    // Absolute paths: the fake inherited env replaces PATH too.
    const script = `${reviewerUnsetLines(storeNames)}\n/usr/bin/env -0`
    const out = execFileSync('/bin/bash', ['-c', script], {
      env: inherited,
      encoding: 'utf8',
    })
    const env: Record<string, string> = {}
    for (const entry of out.split('\0')) {
      const i = entry.indexOf('=')
      if (i > 0) env[entry.slice(0, i)] = entry.slice(i + 1)
    }
    return env
  }

  it('no inherited secret, connection string or store name survives; ordinary and kept names do', () => {
    const inherited: Record<string, string> = {}
    for (const n of [...CONNECTION_STRINGS, ...SERVICE_SECRETS, ...ORDINARY, ...KEPT]) inherited[n] = fake(n)
    inherited.GHL_API = fake('GHL_API')
    inherited.BOOKING_DOMAIN = fake('BOOKING_DOMAIN')
    inherited.lower_case_db_password = fake('lower_case_db_password')
    const env = survivors(['GHL_API', 'BOOKING_DOMAIN', 'CC_SESSION_TOKEN'], inherited)
    for (const n of [...CONNECTION_STRINGS, ...SERVICE_SECRETS, 'GHL_API', 'BOOKING_DOMAIN', 'lower_case_db_password']) {
      expect(env[n], n).toBeUndefined()
    }
    for (const n of [...ORDINARY, ...KEPT]) expect(env[n], n).toBe(fake(n))
    const dump = JSON.stringify(env)
    expect(dump).not.toContain('database_url')
    expect(dump).not.toContain('eb_key_acme')
  })

  it('the shell sweep is at least as broad as the TypeScript rule', () => {
    // Every name the TS rule withholds must also be swept from an inherited env.
    const inherited: Record<string, string> = {}
    for (const n of [...CONNECTION_STRINGS, ...SERVICE_SECRETS]) inherited[n] = 'x'
    const env = survivors([], inherited)
    for (const n of [...CONNECTION_STRINGS, ...SERVICE_SECRETS]) expect(env[n], n).toBeUndefined()
  })

  it('names only: the lines never carry a value, and a bad store name is skipped', () => {
    const lines = reviewerUnsetLines(['DATABASE_URL', 'bad name;rm -rf /', 'A$(id)'])
    expect(lines).toContain('unset DATABASE_URL')
    expect(lines).not.toContain('rm -rf')
    expect(lines).not.toContain('$(id)')
  })
})
