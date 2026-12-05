/**
 * Settings → Phone app (obj 902333): put the app on an iPhone (or any phone)
 * Home Screen so it opens as an app, not as a Safari tab.
 *
 * Behind Cloudflare Access a Home Screen app keeps itself signed in with a
 * pass for that phone (server: routes/home-screen-app.ts). A phone that is
 * already signed in when it opens the app gets one by itself; otherwise the app
 * shows a "Connect this app" page and asks for the one-time code made here.
 * This screen also lists the phones that hold a pass, so one can be removed.
 */
import { useEffect, useState } from 'react'
import { api, ApiError } from '../../lib/api'
import { Button } from '../ui/Button'
import { Alert } from '../ui/Alert'
import { SectionHeader } from '../ui/SettingsSection'

interface PassRow { id: number; label: string; via: 'code' | 'device'; created_at: string; last_used_at: string | null }
interface PassesResponse { access_in_front: boolean; service_token: boolean; passes: PassRow[] }

function when(iso: string | null): string {
  if (!iso) return 'never'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

export function SettingsPhoneApp() {
  const [data, setData] = useState<PassesResponse | null>(null)
  const [code, setCode] = useState<{ code: string; expires_at: string } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function reload() {
    try {
      setData(await api.get<PassesResponse>('/home-screen-app/passes'))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load your phones')
    }
  }
  useEffect(() => { void reload() }, [])

  async function getCode() {
    setBusy(true)
    setError('')
    try {
      setCode(await api.post<{ code: string; expires_at: string }>('/home-screen-app/code'))
    } catch (err) {
      const body = err instanceof ApiError ? (err.body as { error?: string } | null) : null
      setError(body?.error || (err instanceof Error ? err.message : 'Could not make a code'))
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: number) {
    setError('')
    try {
      await api.del(`/home-screen-app/passes/${id}`)
      await reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove it')
    }
  }

  return (
    <div className="space-y-6">
      <section className="rounded-lg border border-line bg-surface-1 p-5" aria-labelledby="phone-app-heading">
        <SectionHeader
          headingId="phone-app-heading"
          className="mb-4"
          title="Add the app to your Home Screen"
          description="It then opens full screen, like an app, instead of as a browser tab."
        />
        <ol className="max-w-prose list-decimal space-y-1 pl-5 text-sm leading-relaxed text-fg-1">
          <li>On the phone, open this site in Safari (Chrome on Android) and sign in.</li>
          <li>Tap Share, then <strong>Add to Home Screen</strong>. Leave <strong>Open as Web App</strong> on if your iPhone shows it.</li>
          <li>Open the new icon. If it asks for a code, get one below and type it in.</li>
        </ol>
        <p className="mt-3 max-w-prose text-sm text-fg-2">
          Already have an icon that opens in Safari? Delete it and add it again from a signed-in Safari tab: an icon
          saved as a web page bookmark cannot be turned into an app.
        </p>
      </section>

      <section className="rounded-lg border border-line bg-surface-1 p-5" aria-labelledby="phone-app-code-heading">
        <SectionHeader
          headingId="phone-app-code-heading"
          className="mb-4"
          title="Connect a phone"
          description="A one-time code for the app's Connect page. It works once and lasts 10 minutes."
        />
        {error && <Alert tone="alarm" title={error} className="mb-3" />}
        {data && !data.access_in_front ? (
          <p className="max-w-prose text-sm text-fg-2">
            This site is not behind Cloudflare Access, so the Home Screen app signs in on this site with your normal
            sign-in. No code needed.
          </p>
        ) : (
          <div className="space-y-3">
            {data && !data.service_token && (
              <Alert
                tone="amber"
                title="An admin still needs to add this install's Cloudflare Access service token. Until then a connected phone cannot reopen its sign-in by itself."
              />
            )}
            {code && (
              <div data-testid="phone-app-code">
                <div className="font-mono text-2xl font-semibold text-fg-0">{code.code}</div>
                <div className="mt-1 text-xs text-fg-3">Works until {when(code.expires_at)}.</div>
              </div>
            )}
            <Button variant={code ? 'secondary' : 'primary'} disabled={busy} onClick={() => void getCode()}>
              {code ? 'Get a new code' : 'Get a code'}
            </Button>
          </div>
        )}
      </section>

      <section className="rounded-lg border border-line bg-surface-1 p-5" aria-labelledby="phone-app-list-heading">
        <SectionHeader headingId="phone-app-list-heading" className="mb-4" title="Connected phones" />
        {!data ? (
          <div className="text-base text-fg-3">Loading…</div>
        ) : data.passes.length === 0 ? (
          <p className="text-sm text-fg-2">No phone is connected yet.</p>
        ) : (
          <ul className="divide-y divide-line-soft">
            {data.passes.map(p => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="min-w-0">
                  <div className="text-base text-fg-0">{p.label}</div>
                  <div className="text-xs text-fg-3">Connected {when(p.created_at)} · last used {when(p.last_used_at)}</div>
                </div>
                <Button variant="ghost" size="sm" onClick={() => void remove(p.id)}>Remove</Button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
