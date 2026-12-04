import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  ANTIGRAVITY_SEED_MODELS,
  AGY_INLINE_PROMPT_MAX_BYTES,
  antigravityApiKeyMode,
  antigravityAuthAvailable,
  antigravityLoginCommand,
  antigravityModelLabel,
  antigravityRunLine,
  antigravityTokenFile,
  applyAntigravitySessionEnv,
  buildAntigravityCommand,
  cleanAuthorizationCode,
  effortFromModelId,
  looksLikeAntigravityModel,
  normalizeAgyEventForDeathScan,
  parseAgyLoginScreen,
  parseAgyModels,
  parseAgyResult,
} from './antigravity-engine.js'
import { buildClaudeCommand } from './session-spawn-command.js'

// Pane text captured from agy 1.5.20 in tmux (signed out), state value shortened.
const MENU_PANE = `
     ▄▀▀▄
 Welcome to the Antigravity CLI. You are currently not signed in.
 Select login method:
 > 1. Google OAuth
   2. Use a Google Cloud project
   ↑/↓ Navigate · enter Select
`
const URL_PANE = `
 Your browser should open automatically. If not:
 https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&code_challenge=EmLVH1lIw45dz9WIUgEaWgUXVWTtW_gAT5rJO
 GbpyNw&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform+http
 s%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.email+openid&state=W8qWDaz8T_4vAboSxRcVVg
 If you aren't automatically redirected, paste the authorization code below:
 authorization code...
`
// The single-line form agy prints in print mode.
const PRINT_MODE = `Authentication required. Please visit the URL to log in:
  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=abc.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=xyz

Waiting for authentication (timeout 60s)...`

// The terminal line agy 1.5.20 wrote for a failed run.
const AGY_ERROR_RESULT = { event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'authentication failed or timed out', duration_seconds: 0, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }, finished_reason: 'error' } }

describe('agy sign-in screen', () => {
  it('recognises the login-method menu (so the server can pick Google OAuth)', () => {
    expect(parseAgyLoginScreen(MENU_PANE)).toEqual({ state: 'menu' })
  })

  it('re-joins the Google sign-in URL the TUI draws across several lines', () => {
    const s = parseAgyLoginScreen(URL_PANE)
    expect(s.state).toBe('url')
    const url = new URL((s as { url: string }).url)
    expect(url.hostname).toBe('accounts.google.com')
    expect(url.searchParams.get('redirect_uri')).toBe('https://antigravity.google/oauth-callback')
    expect(url.searchParams.get('code_challenge')).toBe('EmLVH1lIw45dz9WIUgEaWgUXVWTtW_gAT5rJOGbpyNw')
    expect(url.searchParams.get('scope')).toContain('cloud-platform https://www.googleapis.com/auth/userinfo.email')
    expect(url.searchParams.get('state')).toBe('W8qWDaz8T_4vAboSxRcVVg')
  })

  it('reads the one-line URL of print mode too', () => {
    const s = parseAgyLoginScreen(PRINT_MODE)
    expect(s.state).toBe('url')
    expect((s as { url: string }).url).toMatch(/state=xyz$/)
  })

  it('never offers a non-Google link, and reports a rejected code', () => {
    expect(parseAgyLoginScreen('open https://evil.example/o/oauth2/auth?client_id=x&redirect_uri=y').state).toBe('unknown')
    expect(parseAgyLoginScreen('Error: invalid_grant: Bad Request')).toEqual({ state: 'error', message: 'invalid_grant' })
  })

  it('matches the Google host exactly, not as text inside another link (obj 902001)', () => {
    // Google's address inside a query string or a look-alike host is not Google.
    expect(parseAgyLoginScreen('open https://evil.example/x?u=https://accounts.google.com/o/oauth2/auth&client_id=x&redirect_uri=y').state).toBe('unknown')
    expect(parseAgyLoginScreen('open https://accounts.google.com.evil.example/o/oauth2/auth?client_id=x&redirect_uri=y').state).toBe('unknown')
    expect(parseAgyLoginScreen('open https://accounts.google.com@evil.example/o/oauth2/auth?client_id=x&redirect_uri=y').state).toBe('unknown')
    // Another link earlier on the screen does not hide the real one.
    const s = parseAgyLoginScreen(`Docs: https://antigravity.google/docs\n${PRINT_MODE}`)
    expect(s.state).toBe('url')
    expect(new URL((s as { url: string }).url).hostname).toBe('accounts.google.com')
  })

  it('accepts a pasted code or the whole callback URL, and refuses shell / tmux control text', () => {
    expect(cleanAuthorizationCode(' 4/0AanRRrs-abc_DEF.123 ')).toBe('4/0AanRRrs-abc_DEF.123')
    expect(cleanAuthorizationCode('https://antigravity.google/oauth-callback?code=4%2F0Aab&scope=x')).toBe('4/0Aab')
    for (const bad of ['', '   ', 'a b', 'x;rm -rf /', '$(id)', '`id`', 'C-c', 'x\ny', 'x'.repeat(600), 42, null]) {
      expect(cleanAuthorizationCode(bad as unknown)).toBe(bad === 'C-c' ? 'C-c' : null)
    }
  })

  it('the sign-in command strips every API-key / ADC / Vertex switch and forces file token storage in the seat HOME', () => {
    const cmd = antigravityLoginCommand('/app/data/cc-accounts/s7')
    expect(cmd.startsWith('runuser -u ccuser -- env ')).toBe(true)
    for (const name of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GEMINI_BASE_URL']) {
      expect(cmd).toContain(`-u ${name}`)
    }
    expect(cmd).toContain('HOME=/app/data/cc-accounts/s7')
    expect(cmd).toContain('AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true')
    expect(cmd).toContain('DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent')
    expect(cmd.endsWith(' agy')).toBe(true)
    expect(() => antigravityLoginCommand('/tmp/x; rm -rf /')).toThrow(/shell-safe/)
  })
})

describe('seat login files', () => {
  let home: string
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-seat-')) })
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

  const writeToken = (name = 'antigravity-oauth-token') => {
    const dir = path.join(home, '.gemini', 'antigravity-cli')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ fake: 'token-file-for-tests' }))
  }

  it('is not signed in until agy has written its token file', () => {
    expect(antigravityAuthAvailable(home)).toBe(false)
    writeToken()
    expect(antigravityAuthAvailable(home)).toBe(true)
    expect(antigravityTokenFile(home)).toBe(path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))
  })

  it('finds a differently named token file (the name is not documented)', () => {
    writeToken('jetski-standalone-oauth-token')
    expect(antigravityAuthAvailable(home)).toBe(true)
  })

  it('a symlinked token file does not count (never followed)', () => {
    const dir = path.join(home, '.gemini', 'antigravity-cli')
    fs.mkdirSync(dir, { recursive: true })
    const target = path.join(home, 'elsewhere')
    fs.writeFileSync(target, 'x'.repeat(40))
    fs.symlinkSync(target, path.join(dir, 'antigravity-oauth-token'))
    expect(antigravityAuthAvailable(home)).toBe(false)
  })

  it("agy's API-key mode (modelProvider gemini) is refused even with a token present", () => {
    writeToken()
    fs.writeFileSync(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }))
    expect(antigravityApiKeyMode(home)).toBe(true)
    expect(antigravityAuthAvailable(home)).toBe(false)
  })
})

describe('models', () => {
  it('seeds Gemini 4 Neon at the effort levels agy lists', () => {
    expect(ANTIGRAVITY_SEED_MODELS.map(m => m.id)).toEqual(['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh'])
    expect(ANTIGRAVITY_SEED_MODELS.every(m => looksLikeAntigravityModel(m.id))).toBe(true)
  })

  it('parses `agy models` output and labels each id', () => {
    const out = 'Fetching available models...\n* gemini-4-neon-high (default)\n  gemini-4-neon-xhigh\n  gemini-3.8-flash-medium  Fast\n  gemini-4-neon-high\n'
    expect(parseAgyModels(out)).toEqual(['gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-3.8-flash-medium'])
    expect(parseAgyModels('Error: Please sign in to view available models.')).toEqual([])
    expect(antigravityModelLabel('gemini-4-neon-xhigh')).toBe('Gemini 4 Neon (xhigh)')
    expect(antigravityModelLabel('gemini-3.8-flash-medium')).toBe('Gemini 3.8 Flash (medium)')
    expect(effortFromModelId('gemini-4-neon')).toBeNull()
  })

  it('only Neon-shaped Gemini ids are treated as Antigravity by the id heuristic', () => {
    expect(looksLikeAntigravityModel('gemini-4-neon-high')).toBe(true)
    expect(looksLikeAntigravityModel('gemini/gemini-2.0-flash')).toBe(false)
    expect(looksLikeAntigravityModel('claude-opus-5-5')).toBe(false)
  })
})

describe('spawn command', () => {
  it('a Neon card runs agy, never claude, with no dollar flag and no API key', () => {
    const cmd = buildClaudeCommand({ engine: 'antigravity', budget: 50, effortLevel: 'medium', model: 'gemini-4-neon-high' })
    expect(cmd).toMatch(/(^|\s)agy --output-format stream-json --dangerously-skip-permissions --disable-slash-commands/)
    expect(cmd).not.toMatch(/(^|\s)claude(\s|$)/)
    expect(cmd).not.toContain('--max-budget-usd')
    expect(cmd).not.toContain('--fallback-model')
    expect(cmd).not.toMatch(/API_KEY/)
    expect(cmd).toContain('--model "gemini-4-neon-high"')
    // The slug carries the effort, so no --effort flag is added.
    expect(cmd).not.toContain('--effort')
    expect(cmd).toContain('--print-timeout 6h')
  })

  it('a slug without an effort gets the card effort; resume uses agy conversation ids', () => {
    expect(buildAntigravityCommand({ model: 'gemini-4-neon', effortLevel: 'max' })).toContain('--effort max')
    const resumed = buildAntigravityCommand({ model: 'gemini-4-neon-high', effortLevel: 'medium', resumeSessionId: 'conv-123' })
    expect(resumed).toContain('--conversation "conv-123"')
    expect(buildAntigravityCommand({ effortLevel: 'medium', printTimeout: '2h' })).toContain('--model "gemini-4-neon-high"')
  })

  it('a short brief goes inline; a long one is handed over as a file (one argv string is capped)', () => {
    const line = antigravityRunLine('agy --x', '/tmp/cc-scripts/s1.prompt', '>> "/t/s1.jsonl"', ' 2>> "/t/s1.log"')
    expect(line).toContain(`-le ${AGY_INLINE_PROMPT_MAX_BYTES}`)
    expect(line).toContain('agy --x -p="$(cat "/tmp/cc-scripts/s1.prompt")" >> "/t/s1.jsonl" 2>> "/t/s1.log"')
    expect(line).toContain('agy --x --add-dir "/tmp/cc-scripts" -p="Your complete task brief is in the file /tmp/cc-scripts/s1.prompt.')
  })

  it('the session env loses every switch that would move agy off the subscription, and keeps ordinary secrets', () => {
    const env = applyAntigravitySessionEnv({ GEMINI_API_KEY: 'fake-gemini', AGY_ADC_AUTH: 'true', GOOGLE_GENAI_USE_VERTEXAI: 'true', GOOGLE_GEMINI_BASE_URL: 'https://proxy.example', APIFY_API_TOKEN: 'fake-apify' })
    expect(env.GEMINI_API_KEY).toBeUndefined()
    expect(env.AGY_ADC_AUTH).toBeUndefined()
    expect(env.GOOGLE_GENAI_USE_VERTEXAI).toBeUndefined()
    expect(env.GOOGLE_GEMINI_BASE_URL).toBeUndefined()
    expect(env.APIFY_API_TOKEN).toBe('fake-apify')
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1')
    expect(env.GEMINI_FORCE_FILE_STORAGE).toBe('true')
  })
})

describe('agy output', () => {
  it('reads the terminal result line agy writes', () => {
    const ok = parseAgyResult({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'done', usage: { input_tokens: 10, output_tokens: 5 } } })
    expect(ok).toMatchObject({ conversation_id: 'c1', status: 'SUCCESS', response: 'done', input_tokens: 10, output_tokens: 5 })
    expect(parseAgyResult({ type: 'result' })).toBeNull()
  })

  it('an errored run is reshaped for the seat-failure scan; a good one is left alone', () => {
    expect(normalizeAgyEventForDeathScan(AGY_ERROR_RESULT)).toEqual({ type: 'result', subtype: 'error', is_error: true, error: 'authentication failed or timed out' })
    const good = { event: 'result', result: { status: 'SUCCESS' } }
    expect(normalizeAgyEventForDeathScan(good)).toBe(good)
    const claude = { type: 'assistant' }
    expect(normalizeAgyEventForDeathScan(claude)).toBe(claude)
  })
})
