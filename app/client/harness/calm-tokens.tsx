/**
 * Fixture harness for the Calm design tokens (obj 902309).
 *
 * Not part of the app bundle — `vite build` builds from index.html only. It
 * renders the token sheet (colours, signals, the accent set, type, radius,
 * elevation), the shared primitives on those tokens and the logo kit, so they
 * can be screenshotted in light and dark, and with the Clay brand swapped in:
 *
 *   npx vite --port 5199  →  http://localhost:5199/harness/calm-tokens.html?theme=dark&brand=clay
 */
import { createRoot } from 'react-dom/client'
import { Check, Send } from 'lucide-react'
import { deriveAccent } from '@operationkit/shared'
import '../src/index.css'
import { Button, Badge, StatusPill, Card, CardHeader, CardBody } from '../src/components/ui'
import { Input } from '../src/components/ui/Field'
import { BrandLogo } from '../src/components/BrandLogo'
import { invalidateBranding, DEFAULT_BRANDING, type Branding } from '../src/hooks/useBranding'
import icon from '../src/assets/brand/icon.svg'
import iconDark from '../src/assets/brand/icon-dark.svg'
import wordmark from '../src/assets/brand/wordmark.svg'
import wordmarkDark from '../src/assets/brand/wordmark-dark.svg'
import stacked from '../src/assets/brand/stacked.svg'
import stackedDark from '../src/assets/brand/stacked-dark.svg'

const params = new URLSearchParams(location.search)
const theme = params.get('theme') === 'dark' ? 'dark' : 'light'
const clay = params.get('brand') === 'clay'
const tokens = clay
  // The Clay alternate brand (Figma 40:532): on-solid derived like Settings › Branding does.
  ? { ...DEFAULT_BRANDING.tokens, accent: '#C8643F', accentHover: '#B35535', accentPress: '#9A4729', accentFg: deriveAccent('#C8643F').fg, accentTint: '#d977571f', accentText: '#b75939' } as typeof DEFAULT_BRANDING.tokens
  : DEFAULT_BRANDING.tokens

const KIT: Branding = {
  ...DEFAULT_BRANDING,
  tokens,
  icon_url: icon, icon_dark_url: iconDark, wordmark_url: wordmark, wordmark_dark_url: wordmarkDark,
  stacked_url: stacked, stacked_dark_url: stackedDark,
}
// Seed the branding cache through the real publish path (applyBrandTokens):
// the harness never calls /api/branding, so no server is involved.
void invalidateBranding(KIT)

const GROUPS: Array<[string, string[]]> = [
  ['Backgrounds', ['bg-canvas', 'bg-sidebar', 'bg-raised', 'bg-inset', 'bg-hover', 'bg-field', 'bg-inverse']],
  ['Text', ['text-primary', 'text-secondary', 'text-tertiary', 'text-disabled']],
  ['Lines', ['line-default', 'line-strong']],
  ['Signals', ['sig-ok', 'sig-warn', 'sig-bad', 'sig-needs', 'sig-review']],
  ['Accent', ['accent-solid', 'accent-solid-hover', 'accent-solid-press', 'accent-tint', 'accent-on-solid', 'accent-text', 'accent-focus']],
]

function Swatch({ name }: { name: string }) {
  return (
    <div className="flex w-32 flex-col gap-1">
      <div className="h-10 rounded-md" style={{ background: `var(--${name})`, border: '1px solid var(--line-strong)' }} />
      <code style={{ ...T('mono'), ...C('text-secondary') }}>--{name}</code>
    </div>
  )
}

const T = (role: string) => ({ font: `var(--type-${role})`, letterSpacing: role === 'page-title' || role === 'title' ? `var(--type-${role}-tracking)` : undefined })
const C = (v: string) => ({ color: `var(--${v})` })

function Chip({ sig, children }: { sig: string; children: string }) {
  return <span style={{ ...T('label'), background: `var(--sig-${sig}-tint)`, color: `var(--sig-${sig}-text)`, borderRadius: 'var(--radius-pill)', padding: '4px 10px' }}>{children}</span>
}

function App() {
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6 p-8">
      <div>
        <h1 style={{ ...T('page-title'), ...C('text-primary') }}>Calm tokens</h1>
        <p style={{ ...T('body'), ...C('text-secondary') }}>{theme === 'dark' ? 'Dark' : 'Light'} theme · {clay ? 'Clay brand' : 'Blue brand (default)'}</p>
      </div>

      {GROUPS.map(([title, names]) => (
        <section key={title} className="flex flex-col gap-2">
          <h2 style={{ ...T('heading'), ...C('text-primary') }}>{title}</h2>
          <div className="flex flex-wrap gap-3">{names.map(n => <Swatch key={n} name={n} />)}</div>
        </section>
      ))}

      <section className="flex flex-col gap-2">
        <h2 style={{ ...T('heading'), ...C('text-primary') }}>Status</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Chip sig="needs">Needs you</Chip>
          <Chip sig="review">Ready for review</Chip>
          <Chip sig="ok">Done</Chip>
          <Chip sig="warn">Waiting</Chip>
          <Chip sig="bad">Failed</Chip>
          <span className="mx-2 text-secondary">·</span>
          <StatusPill status="human" /><StatusPill status="ai" /><StatusPill status="working" /><StatusPill status="done" />
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 style={{ ...T('heading'), ...C('text-primary') }}>Buttons and fields (shared primitives)</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" leftIcon={<Check className="h-4 w-4" />}>Approve recommended</Button>
          <Button variant="secondary">Choose the other option</Button>
          <Button variant="ghost">Cancel</Button>
          <Button variant="danger">Delete</Button>
          <Badge tone="accent">accent</Badge><Badge tone="verify">verify</Badge><Badge tone="alarm">alarm</Badge>
        </div>
        <div className="flex max-w-xl items-center gap-2 p-2" style={{ borderRadius: 'var(--radius-composer)', border: '1px solid var(--line-strong)', background: 'var(--bg-field)', boxShadow: 'var(--elevation-popover)' }}>
          <Input placeholder="Tell General what you need…" className="border-0" />
          <Button variant="primary" aria-label="Send"><Send className="h-4 w-4" /></Button>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 style={{ ...T('heading'), ...C('text-primary') }}>Type scale (Inter · JetBrains Mono)</h2>
        <div className="flex flex-col gap-1">
          <span style={{ ...T('page-title'), ...C('text-primary') }}>Page title 32/40</span>
          <span style={{ ...T('title'), ...C('text-primary') }}>Title 24/32</span>
          <span style={{ ...T('heading'), ...C('text-primary') }}>Heading 16/24</span>
          <span style={{ ...T('body'), ...C('text-primary') }}>Body 15/24 — A loop is one goal a bot owns from start to finish.</span>
          <span style={{ ...T('body-strong'), ...C('text-primary') }}>Body strong 15/24</span>
          <span style={{ ...T('body-sm'), ...C('text-secondary') }}>Body sm 13/20</span>
          <span style={{ ...T('label'), ...C('text-primary') }}>Label 13/16</span>
          <span style={{ ...T('caption'), ...C('text-secondary') }}>Caption 12/16</span>
          <span style={{ ...T('mono'), ...C('text-primary') }}>Mono 12/16 · #902309</span>
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <h2 style={{ ...T('heading'), ...C('text-primary') }}>Radius and elevation</h2>
        <div className="flex flex-wrap gap-4">
          {(['xs', 'sm', 'md', 'lg', 'composer', 'xl', 'pill'] as const).map(r => (
            <div key={r} className="flex h-14 w-20 items-center justify-center" style={{ ...T('caption'), borderRadius: `var(--radius-${r})`, border: '1px solid var(--line-strong)', background: 'var(--bg-inset)' }}>{r}</div>
          ))}
          {(['popover', 'modal', 'drawer'] as const).map(e => (
            <div key={e} className="flex h-14 w-28 items-center justify-center rounded-lg" style={{ ...T('caption'), background: 'var(--bg-raised)', boxShadow: `var(--elevation-${e})` }}>{e}</div>
          ))}
        </div>
      </section>

      <Card>
        <CardHeader title="Logo kit" eyebrow="Mark · horizontal · stacked — picked per theme" />
        <CardBody className="flex flex-wrap items-end gap-8">
          <BrandLogo branding={KIT} theme={theme} layout="mark" size="lg" showName={false} />
          <BrandLogo branding={KIT} theme={theme} layout="horizontal" size="lg" />
          <BrandLogo branding={KIT} theme={theme} layout="stacked" size="lg" />
        </CardBody>
      </Card>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
