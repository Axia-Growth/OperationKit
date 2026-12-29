import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { Alert, Button, cn } from '../ui'
import type { AgentIdentityStatus, ChatAgentInfo } from './types'
import { AgentOwnSecretsSection } from './AgentOwnSecretsSection'

/* Identity (obj 903028, multiplayer phase 6, spec §9.1). A Team agent gets its
   OWN mailbox, so its drafts are clearly the agent's, not a teammate's:
   1. make the mailbox in Google Workspace (outside the app),
   2. enter its address here,
   3. Connect and sign in to Google AS that mailbox (the server stores nothing
      if a different account signs in),
   4. Run checks.
   Phase 8 adds GitHub: paste a fine-grained token for the agent's own machine
   account (never a person's), then Run GitHub checks. Or (option B) make a
   GitHub App for it: the browser POSTs the server's manifest to GitHub, GitHub
   sends it back here with a one-time code, this pane hands the code to the
   server, then opens the app's install page and hands back the installation.
   Shown only while the install's multiplayer switch is on. Every rule is the
   server's: this pane asks /api/agent-chat/agents/:slug/identity* and shows the
   answer (addresses and states, never a token). */

function valid(r: unknown): AgentIdentityStatus | null {
  const v = r as AgentIdentityStatus | null
  return v && typeof v === 'object' && Array.isArray(v.checks) && typeof v.google === 'object' ? v : null
}

const CHECK_LABEL: Record<AgentIdentityStatus['checks'][number]['key'], string> = {
  address: 'Mailbox address',
  google: 'Google sign-in',
  token: 'Sign-in refresh',
  gmail: 'Gmail answers',
}

const GITHUB_CHECK_LABEL: Record<NonNullable<AgentIdentityStatus['github']>['checks'][number]['key'], string> = {
  github: 'GitHub account',
  github_login: 'GitHub answers',
  github_repos: 'Repos it reaches',
  github_expiry: 'Token expiry',
}

/** GitHub's manifest flow wants a real form POST from the browser (field `manifest`). */
export function postManifest(url: string, manifest: unknown): void {
  if (!url.startsWith('https://github.com/')) return
  const f = document.createElement('form')
  f.method = 'post'
  f.action = url
  const i = document.createElement('input')
  i.type = 'hidden'
  i.name = 'manifest'
  i.value = JSON.stringify(manifest)
  f.appendChild(i)
  document.body.appendChild(f)
  f.submit()
}

function Dot({ ok }: { ok: boolean | null }) {
  return (
    <span
      aria-hidden
      className={cn('inline-block h-2.5 w-2.5 shrink-0 rounded-full', ok === true ? 'bg-[var(--ok,#16a34a)]' : ok === false ? 'bg-[var(--alarm,#dc2626)]' : 'bg-surface-2')}
    />
  )
}

export function AgentIdentitySection({ agent }: { agent: ChatAgentInfo }) {
  const base = `/agent-chat/agents/${encodeURIComponent(agent.slug)}/identity`
  const [info, setInfo] = useState<AgentIdentityStatus | null>(null)
  const [missing, setMissing] = useState(false)
  const [email, setEmail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [ghToken, setGhToken] = useState('')
  const [ghLogin, setGhLogin] = useState('')
  const [ghOrg, setGhOrg] = useState('')

  const load = useCallback(async () => {
    try {
      const r = valid(await api.get<AgentIdentityStatus>(base))
      setInfo(r)
      setMissing(false)
      if (r?.identity_email) setEmail(r.identity_email)
    } catch {
      // 404 = below manager on this agent (the server never says more).
      setMissing(true)
    }
  }, [base])

  useEffect(() => { setInfo(null); setError(null); void load() }, [load])

  // Back from GitHub (option B): finish the step with this person's own session, then tidy the URL.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search)
    const state = q.get('gh_app_state')
    if (!state) return
    const code = q.get('gh_app_code')
    const installation = q.get('gh_app_installation')
    for (const k of ['gh_app_state', 'gh_app_code', 'gh_app_installation']) q.delete(k)
    const rest = q.toString()
    window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}`)
    const finish = async () => {
      setBusy(true)
      setError(null)
      try {
        if (code) {
          const r = await api.post<AgentIdentityStatus & { install_url?: string }>(`${base}/github/app/created`, { code, state })
          const v = valid(r)
          if (v) setInfo(v)
          if (r?.install_url) window.location.assign(r.install_url)
        } else if (installation) {
          const v = valid(await api.post(`${base}/github/app/installed`, { installation_id: installation, state }))
          if (v) setInfo(v)
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'GitHub did not finish. Start again.')
      } finally {
        setBusy(false)
      }
    }
    void finish()
  }, [base])

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      const r = valid(await fn())
      if (r) setInfo(r)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work.')
    } finally {
      setBusy(false)
    }
  }

  const connect = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await api.post<{ auth_url?: string }>(`${base}/google/connect`, {})
      if (r?.auth_url) window.location.assign(r.auth_url)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start Google sign-in.')
      setBusy(false)
    }
  }

  const id = (k: string) => `agent-identity-${k}-${agent.slug}`

  return (
    <section aria-labelledby={id('title')} className="flex flex-col gap-3 border-t border-line pt-4" data-testid="agent-identity">
      <h4 id={id('title')} className="font-display text-sm font-semibold text-fg-0">Identity</h4>
      {missing && <p className="text-xs text-fg-2">Only a manager or the owner of this agent sets up its mailbox.</p>}
      {info && !info.team && (
        <p className="text-xs text-fg-2">A Private agent uses its owner's own email. Make it a Team agent (Sharing) to give it a mailbox of its own.</p>
      )}
      {error && <Alert tone="alarm">{error}</Alert>}

      {info?.team && (
        <>
          <p className="text-xs text-fg-2">
            Give this agent its own Google Workspace mailbox, for example ai@{info.allowed_domains[0] ?? 'yourcompany.com'}. First add that user in
            Google Workspace Admin (Users → Add user). It needs its own seat: a plain alias cannot sign in.
          </p>

          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={e => { e.preventDefault(); void run(() => api.put(`${base}/email`, { email })) }}
            data-testid="agent-identity-email"
          >
            <label className="flex flex-col gap-1 text-xs text-fg-2">
              Mailbox address
              <input
                type="email"
                className="rounded-md border border-line bg-surface-0 px-2 py-1 text-sm text-fg-0"
                value={email}
                onChange={e => setEmail(e.target.value)}
                disabled={busy}
                placeholder={`ai@${info.allowed_domains[0] ?? 'yourcompany.com'}`}
              />
            </label>
            <Button size="sm" type="submit" disabled={busy || !email.trim() || email.trim().toLowerCase() === info.identity_email}>Save address</Button>
          </form>
          {info.allowed_domains.length > 0 && (
            <p className="text-xs text-fg-2">Allowed domains: {info.allowed_domains.join(', ')}</p>
          )}

          {info.identity_email && (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={() => { void connect() }} disabled={busy || !info.google_configured}>
                {info.google.connected ? 'Connect again' : 'Connect Google'}
              </Button>
              <span className="text-xs text-fg-2">
                {info.google_configured
                  ? `Sign in as ${info.identity_email}. A private window helps if you are signed in to your own account.`
                  : 'Google sign-in is not set up on this server yet.'}
              </span>
            </div>
          )}

          <ul className="flex flex-col divide-y divide-line rounded-md border border-line" aria-label="Identity checks" data-testid="agent-identity-checks">
            {info.checks.map(c => (
              <li key={c.key} className="flex items-center gap-2 px-3 py-2 text-sm">
                <Dot ok={c.ok} />
                <span className="text-fg-0">{CHECK_LABEL[c.key]}</span>
                <span className="text-xs text-fg-2">{c.detail}</span>
              </li>
            ))}
          </ul>

          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="ghost" onClick={() => { void run(() => api.post(`${base}/check`, {})) }} disabled={busy || !info.google.matches}>Run checks</Button>
            {info.identity_email && (
              <Button size="sm" variant="ghost" onClick={() => { void run(() => api.del(base)) }} disabled={busy}>Remove mailbox</Button>
            )}
          </div>

          {info.github && (
            <div className="flex flex-col gap-2 border-t border-line pt-3" data-testid="agent-identity-github">
              <h5 className="text-sm font-semibold text-fg-0">GitHub</h5>
              <p className="text-xs text-fg-2">
                Make a GitHub account for this agent (for example example-ai-bot), invite it to only the repos it needs, and make a
                fine-grained token for it while signed in as that account (contents and pull requests: read and write). Never use
                a person's own token.
              </p>
              <form
                className="flex flex-wrap items-end gap-2"
                onSubmit={e => {
                  e.preventDefault()
                  void run(async () => {
                    const r = await api.put(`${base}/github`, { token: ghToken, expected_login: ghLogin || undefined })
                    setGhToken('')
                    return r
                  })
                }}
              >
                <label className="flex flex-col gap-1 text-xs text-fg-2">
                  Account username
                  <input
                    className="rounded-md border border-line bg-surface-0 px-2 py-1 text-sm text-fg-0"
                    value={ghLogin}
                    onChange={e => setGhLogin(e.target.value)}
                    disabled={busy}
                    placeholder={info.github.login ?? 'example-ai-bot'}
                    autoComplete="off"
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-fg-2">
                  Token
                  <input
                    type="password"
                    className="rounded-md border border-line bg-surface-0 px-2 py-1 text-sm text-fg-0"
                    value={ghToken}
                    onChange={e => setGhToken(e.target.value)}
                    disabled={busy}
                    autoComplete="off"
                    placeholder={info.github.last4 ? `saved ••••${info.github.last4}` : 'github_pat_…'}
                  />
                </label>
                <Button size="sm" type="submit" disabled={busy || !ghToken.trim()}>{info.github.connected ? 'Replace token' : 'Save token'}</Button>
              </form>
              <form
                className="flex flex-wrap items-end gap-2"
                data-testid="agent-identity-github-app"
                onSubmit={e => {
                  e.preventDefault()
                  void run(async () => {
                    const r = await api.post<{ post_url?: string; manifest?: unknown }>(`${base}/github/app`, { org: ghOrg })
                    if (r?.post_url && r.manifest) postManifest(r.post_url, r.manifest)
                    return null
                  })
                }}
              >
                <p className="w-full text-xs text-fg-2">
                  Or make a GitHub App for it instead (commits show as the app's bot, no extra seat). You need to be allowed to
                  make apps in the organisation.
                </p>
                <label className="flex flex-col gap-1 text-xs text-fg-2">
                  GitHub organisation
                  <input
                    className="rounded-md border border-line bg-surface-0 px-2 py-1 text-sm text-fg-0"
                    value={ghOrg}
                    onChange={e => setGhOrg(e.target.value)}
                    disabled={busy}
                    placeholder="your-org"
                    autoComplete="off"
                  />
                </label>
                <Button size="sm" variant="ghost" type="submit" disabled={busy || !ghOrg.trim()}>
                  {info.github.kind === 'app' ? 'Make a new GitHub App' : 'Create GitHub App'}
                </Button>
              </form>
              {info.github.kind === 'app' && (
                <p className="text-xs text-fg-2">
                  GitHub App {info.github.login ?? ''} (app {info.github.app_id ?? '?'}): {info.github.installed ? 'installed' : 'made, not installed yet'}.
                </p>
              )}
              <ul className="flex flex-col divide-y divide-line rounded-md border border-line" aria-label="GitHub checks">
                {info.github.checks.map(c => (
                  <li key={c.key} className="flex items-center gap-2 px-3 py-2 text-sm">
                    <Dot ok={c.ok} />
                    <span className="text-fg-0">{GITHUB_CHECK_LABEL[c.key]}</span>
                    <span className="text-xs text-fg-2">{c.detail}</span>
                  </li>
                ))}
              </ul>
              {info.github.repos && info.github.repos.length > 0 && (
                <p className="text-xs text-fg-2">Repos: {info.github.repos.join(', ')}</p>
              )}
              {info.github.connected && (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="ghost" onClick={() => { void run(() => api.post(`${base}/github/check`, {})) }} disabled={busy}>Run GitHub checks</Button>
                  <Button size="sm" variant="ghost" onClick={() => { void run(() => api.del(`${base}/github`)) }} disabled={busy}>Remove GitHub</Button>
                </div>
              )}
            </div>
          )}
          <AgentOwnSecretsSection agent={agent} />
        </>
      )}
    </section>
  )
}
