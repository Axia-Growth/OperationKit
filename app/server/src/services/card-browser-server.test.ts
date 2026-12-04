/**
 * The separate card-browser container's process (obj 901742): what it serves,
 * under which policy, and that it refuses to run with a secret in its env.
 * scripts/card-browser-container-proof.sh proves the same things live in the
 * real container; this suite pins the contract in the unit gate.
 */
import { describe, it, expect } from 'vitest'
import {
  CARD_BROWSER_CHAT_MCP_PORT,
  CARD_BROWSER_REVIEW_GUARD_PORT,
  CARD_BROWSER_REVIEW_MCP_PORT,
  buildCardBrowserServerMcpArgs,
  cardBrowserChildEnv,
  resolveCardBrowserServerConfig,
  secretLikeEnvNames,
} from './card-browser-server.js'
import { PLAYWRIGHT_MCP_VERSION } from '../lib/browser-pins.js'

const env = (e: Record<string, string>) => e as NodeJS.ProcessEnv
const stock = env({ OK_DOMAIN: 'ops.example.com', CARD_BROWSER_LOOPBACK_UPSTREAM: 'command-center' })

describe('secretLikeEnvNames — the container holds no secrets', () => {
  it('flags the app\'s own secrets, connector credentials and any secret-shaped name', () => {
    const leaked = secretLikeEnvNames(env({
      JWT_SECRET: 'x', INTERNAL_API_SECRET: 'x', TEST_CRED_ENCRYPTION_KEY: 'x', OK_CF_ACCESS_API_TOKEN: 'x',
      OPENAI_API_KEY: 'x', SESSION_JAIL_CLAUDE_OAUTH_TOKEN: 'x', GH_TOKEN: 'x', GOOGLE_OAUTH_CLIENT_ID: 'x',
      CC_MCP_TOKEN_NOTION: 'x', CC_SESSION_TOKEN: 'x', CARD_BROWSER_CF_ACCESS_CLIENT_SECRET: 'x', DATABASE_URL: 'x',
    }))
    expect(leaked).toEqual([
      'CARD_BROWSER_CF_ACCESS_CLIENT_SECRET', 'CC_MCP_TOKEN_NOTION', 'CC_SESSION_TOKEN', 'DATABASE_URL', 'GH_TOKEN',
      'GOOGLE_OAUTH_CLIENT_ID', 'INTERNAL_API_SECRET', 'JWT_SECRET', 'OK_CF_ACCESS_API_TOKEN', 'OPENAI_API_KEY',
      'SESSION_JAIL_CLAUDE_OAUTH_TOKEN', 'TEST_CRED_ENCRYPTION_KEY',
    ])
  })

  it('passes the environment the compose service actually sets', () => {
    expect(secretLikeEnvNames(env({
      PATH: '/usr/bin', HOME: '/tmp', HOSTNAME: 'abc', LANG: 'C.UTF-8', NODE_VERSION: '22', YARN_VERSION: '1',
      PLAYWRIGHT_BROWSERS_PATH: '/usr/local/share/playwright', TZ: 'UTC', OK_DOMAIN: 'ops.example.com',
      CARD_BROWSER_SANDBOX: 'on', CARD_BROWSER_EGRESS_GUARD: 'on', CARD_BROWSER_ALLOWED_ORIGINS: '', CARD_BROWSER_BLOCKED_ORIGINS: '',
      CARD_BROWSER_ALLOW_LOOPBACK: 'on', CARD_BROWSER_ALLOW_PRIVATE_NETWORK: 'off', CARD_BROWSER_ALLOW_METADATA: 'off',
      CARD_BROWSER_LOOPBACK_UPSTREAM: 'command-center', CARD_BROWSER_SERVICE_HOST: 'card-browser',
    }))).toEqual([])
  })
})

describe('resolveCardBrowserServerConfig — two endpoints, two policies', () => {
  it('serves the reviewer under the install policy and forwards loopback to the app container', () => {
    const cfg = resolveCardBrowserServerConfig(stock)
    const review = cfg.endpoints.find((e) => e.name === 'review')!
    expect(review.mcpPort).toBe(CARD_BROWSER_REVIEW_MCP_PORT)
    expect(review.guardPort).toBe(CARD_BROWSER_REVIEW_GUARD_PORT)
    expect(review.policy.allowedOrigins).toContain('https://ops.example.com')
    expect(review.policy.allowLoopback).toBe(true)
    expect(review.loopbackUpstream).toBe('command-center')
    expect(review.policy.allowMetadata).toBe(false)
    expect(review.policy.allowPrivateNetwork).toBe(false)
  })

  it('serves the chat tool under the strict policy: no loopback, no private network, no metadata, sandbox on', () => {
    const cfg = resolveCardBrowserServerConfig(env({ ...stock, CARD_BROWSER_ALLOW_PRIVATE_NETWORK: 'on', CARD_BROWSER_SANDBOX: 'off' }))
    const chat = cfg.endpoints.find((e) => e.name === 'chat')!
    expect(chat.mcpPort).toBe(CARD_BROWSER_CHAT_MCP_PORT)
    expect(chat.policy).toMatchObject({ allowLoopback: false, allowPrivateNetwork: false, allowMetadata: false, sandbox: true })
    expect(chat.loopbackUpstream).toBeNull()
    // Playwright's own origin list agrees with the guard: no localhost at all.
    expect(chat.policy.allowedOrigins.some((o) => /localhost|127\.0\.0\.1|\[::1\]/.test(o))).toBe(false)
    expect(chat.policy.allowedOrigins).toContain('https://ops.example.com')
    expect(new Set(cfg.endpoints.map((e) => e.guardPort)).size).toBe(2)
  })

  it('refuses loopback when there is no upstream (localhost would be the browser container itself)', () => {
    const cfg = resolveCardBrowserServerConfig(env({ OK_DOMAIN: 'ops.example.com' }))
    const review = cfg.endpoints.find((e) => e.name === 'review')!
    expect(review.policy.allowLoopback).toBe(false)
    expect(review.policy.allowedOrigins.some((o) => o.includes('localhost') || o.includes('127.0.0.1'))).toBe(false)
    expect(review.loopbackUpstream).toBeNull()
    expect(cfg.warnings.join(' ')).toMatch(/CARD_BROWSER_LOOPBACK_UPSTREAM/)
  })

  it('rejects an upstream that is not a plain host name', () => {
    const cfg = resolveCardBrowserServerConfig(env({ CARD_BROWSER_LOOPBACK_UPSTREAM: 'http://evil/' }))
    expect(cfg.endpoints[0].loopbackUpstream).toBeNull()
    expect(cfg.endpoints[0].policy.allowLoopback).toBe(false)
  })
})

describe('buildCardBrowserServerMcpArgs — the shared launch contract, served over HTTP', () => {
  const cfg = resolveCardBrowserServerConfig(stock)
  const review = cfg.endpoints[0]
  const args = buildCardBrowserServerMcpArgs(review, 'card-browser', '/usr/local/share/playwright/chromium-1254/chrome-linux64/chrome', '/tmp/out')
  const val = (flag: string) => args[args.indexOf(flag) + 1]

  it('runs the installed CLI (no npx download) with no persistent profile', () => {
    expect(args).not.toContain('-y')
    expect(args.some((a) => a.startsWith('@playwright/mcp@'))).toBe(false)
    expect(args).not.toContain('--user-data-dir')
    expect(args).toContain('--isolated')
    expect(PLAYWRIGHT_MCP_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('keeps every lockdown flag: sandbox, headless, no service workers, origin lists, the guard as proxy', () => {
    expect(args).toContain('--sandbox')
    expect(args).not.toContain('--no-sandbox')
    expect(args).toContain('--headless')
    expect(args).toContain('--block-service-workers')
    expect(val('--proxy-server')).toBe(`http://127.0.0.1:${review.guardPort}`)
    expect(val('--allowed-origins')).toContain('https://ops.example.com')
    expect(val('--blocked-origins')).toContain('169.254.169.254')
  })

  it('always sends loopback through the guard (once), and serves HTTP only to the names the app uses', () => {
    expect(args.filter((a) => a === '--proxy-bypass')).toHaveLength(1)
    expect(val('--proxy-bypass')).toBe('<-loopback>')
    expect(val('--port')).toBe(String(CARD_BROWSER_REVIEW_MCP_PORT))
    expect(val('--host')).toBe('0.0.0.0')
    expect(val('--allowed-hosts').split(',')).toEqual(['card-browser:8931', 'localhost:8931', '127.0.0.1:8931'])
    expect(val('--output-dir')).toBe('/tmp/out')
  })

  it('starts the MCP server with a fixed, secret-free environment', () => {
    const e = cardBrowserChildEnv('/tmp/card-browser/review/home')
    expect(Object.keys(e).sort()).toEqual(['HOME', 'LANG', 'PATH', 'PLAYWRIGHT_BROWSERS_PATH'])
    expect(secretLikeEnvNames(e)).toEqual([])
  })
})
