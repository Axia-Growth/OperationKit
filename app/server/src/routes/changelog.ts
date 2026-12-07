// "What's Shipping" changelog routes (obj 937).
//
// `default` export = the PUBLIC surface (mounted by the lead, no auth — gated by
// CHANGELOG_PUBLIC / CHANGELOG_TOKEN). `internalChangelogRouter` = localhost-only
// seed/admin surface (mounted at /api/internal/changelog by the lead).

import { Router } from 'express'
import type { Request, Response } from 'express'
import { safeEqual } from '../lib/crypto-util.js'
import {
  collectFromMergedPR,
  translateEntry,
  listPublished,
  listAllEntries,
  type MergedPRPayload,
} from '../services/changelog.js'
import type { ChangelogEntry } from '@operationkit/shared'
import { resolveBrandName, resolveBrandTokens } from '../services/branding-config.js'

// ── helpers ──

function esc(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// Category badges are tinted from semantic tones (styles below), so they read
// in light and dark (polish F3 #900804).
const CATEGORY_STYLE: Record<string, { label: string; tone: 'info' | 'warning' | 'success' | 'ai' }> = {
  feature: { label: 'New', tone: 'info' },
  fix: { label: 'Fix', tone: 'warning' },
  improvement: { label: 'Improved', tone: 'success' },
  infra: { label: 'Infra', tone: 'ai' },
}

function monthKey(iso: string): { key: string; label: string } {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return { key: 'unknown', label: 'Recently' }
  const label = d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
  return { key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, label }
}

function fmtDate(iso: string): string {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

function renderEntry(e: ChangelogEntry): string {
  const cat = CATEGORY_STYLE[e.category] || CATEGORY_STYLE.feature
  const shots = (e.screenshots || [])
    .map(
      (url) =>
        `<img class="shot" src="${esc(url)}" loading="lazy" alt="${esc(e.headline)} screenshot" />`
    )
    .join('\n')
  const overview = e.overview
    ? `<details class="how"><summary>How it works</summary><div class="how-body">${esc(
        e.overview
      )}</div></details>`
    : ''
  return `
  <article class="card">
    <div class="badges">
      <span class="badge platform">${esc(e.platform)}</span>
      <span class="badge cat tone-${cat.tone}">${esc(cat.label)}</span>
      <span class="date">${esc(fmtDate(e.merged_at))}</span>
    </div>
    <h3 class="headline">${esc(e.headline || e.title_eng)}</h3>
    ${e.body_stakeholder ? `<p class="body">${esc(e.body_stakeholder)}</p>` : ''}
    ${overview}
    ${shots ? `<div class="shots">${shots}</div>` : ''}
    ${e.pr_url ? `<a class="pr" href="${esc(e.pr_url)}" target="_blank" rel="noopener">View PR</a>` : ''}
  </article>`
}

export function renderPage(entries: ChangelogEntry[], banner?: string): string {
  const brand = resolveBrandName()
  const accent = resolveBrandTokens().accent
  // Group by month, preserving merged_at DESC order.
  const groups: { key: string; label: string; items: ChangelogEntry[] }[] = []
  for (const e of entries) {
    const { key, label } = monthKey(e.merged_at)
    let g = groups.find((x) => x.key === key)
    if (!g) {
      g = { key, label, items: [] }
      groups.push(g)
    }
    g.items.push(e)
  }

  const sections = groups
    .map(
      (g) =>
        `<section class="month"><h2 class="month-title">${esc(g.label)}</h2>${g.items
          .map(renderEntry)
          .join('\n')}</section>`
    )
    .join('\n')

  const empty = entries.length === 0 ? `<p class="empty">No updates published yet — check back soon.</p>` : ''

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>What's shipping · ${esc(brand)}</title>
<meta name="color-scheme" content="light dark" />
<link rel="icon" href="/api/branding/favicon" />
<style>
  /* The install's brand accent and name; light and dark follow the visitor's
     system setting (polish F3 #900804). */
  :root {
    --ink: #1f2328; --muted: #59636e; --line: #d1d9e0; --bg: #f6f8fa;
    --card: #ffffff; --soft: #f6f8fa; --body: #31373d;
    --accent: ${esc(accent)};
    --info: #0969da; --warning: #9a6700; --success: #1a7f37; --ai: #8250df;
    --banner-bg: #fff8c5; --banner-line: #d4a72c66; --banner-fg: #6f4e00;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --ink: #f0f6fc; --muted: #9198a1; --line: #3d444d; --bg: #0d1117;
      --card: #151b23; --soft: #0d1117; --body: #d1d7e0;
      --info: #4493f8; --warning: #d29922; --success: #3fb950; --ai: #ab7df8;
      --banner-bg: #bb800926; --banner-line: #bb800966; --banner-fg: #e3b341;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    line-height: 1.55; -webkit-font-smoothing: antialiased;
  }
  .hero {
    background: var(--card); border-bottom: 1px solid var(--line);
    color: var(--ink); padding: 64px 24px 48px;
  }
  .hero .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 18px; color: var(--muted); font-size: 14px; font-weight: 600; }
  .hero .brand img { width: 22px; height: 22px; border-radius: 5px; }
  .hero .bar { width: 40px; height: 3px; border-radius: 2px; background: var(--accent); margin-bottom: 18px; }
  .hero-inner { max-width: 760px; margin: 0 auto; }
  .hero h1 { margin: 0 0 10px; font-size: 40px; letter-spacing: -0.02em; font-weight: 700; }
  .hero p { margin: 0; font-size: 18px; color: var(--muted); }
  .wrap { max-width: 760px; margin: 0 auto; padding: 40px 24px 80px; }
  .banner {
    background: var(--banner-bg); border: 1px solid var(--banner-line); color: var(--banner-fg);
    padding: 10px 14px; border-radius: 8px; font-size: 13px; margin-bottom: 28px;
  }
  .month { margin-bottom: 40px; }
  .month-title {
    font-size: 13px; text-transform: uppercase; letter-spacing: 0.08em;
    color: var(--muted); font-weight: 600; margin: 0 0 16px; padding-bottom: 8px;
    border-bottom: 1px solid var(--line);
  }
  .card {
    background: var(--card); border: 1px solid var(--line); border-radius: 14px;
    padding: 22px 24px; margin-bottom: 16px;
    box-shadow: 0 1px 2px color-mix(in srgb, var(--ink) 4%, transparent);
  }
  .badges { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; }
  .badge {
    font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px;
  }
  .badge.platform { background: var(--soft); color: var(--body); border: 1px solid var(--line); }
  .badge.tone-info { background: color-mix(in srgb, var(--info) 14%, transparent); color: var(--info); }
  .badge.tone-warning { background: color-mix(in srgb, var(--warning) 16%, transparent); color: var(--warning); }
  .badge.tone-success { background: color-mix(in srgb, var(--success) 14%, transparent); color: var(--success); }
  .badge.tone-ai { background: color-mix(in srgb, var(--ai) 14%, transparent); color: var(--ai); }
  .date { margin-left: auto; font-size: 12px; color: var(--muted); }
  .headline { margin: 4px 0 8px; font-size: 21px; font-weight: 650; letter-spacing: -0.01em; }
  .body { margin: 0 0 12px; color: var(--body); font-size: 15.5px; }
  .how { margin: 8px 0 12px; }
  .how summary {
    cursor: pointer; font-size: 13px; color: var(--accent); font-weight: 600;
    list-style: none; user-select: none;
  }
  .how summary::-webkit-details-marker { display: none; }
  .how summary::before { content: "▸ "; }
  .how[open] summary::before { content: "▾ "; }
  .how-body {
    margin-top: 8px; font-size: 14.5px; color: var(--body);
    background: var(--soft); border-left: 3px solid var(--line); padding: 10px 14px; border-radius: 6px;
  }
  .shots { display: flex; flex-direction: column; gap: 10px; margin: 12px 0; }
  .shot {
    max-width: 100%; border-radius: 10px; border: 1px solid var(--line); display: block;
  }
  .pr {
    display: inline-block; margin-top: 6px; font-size: 13px; color: var(--muted);
    text-decoration: none; border-bottom: 1px dotted var(--muted);
  }
  .pr:hover { color: var(--accent); border-color: var(--accent); }
  .empty { color: var(--muted); text-align: center; padding: 60px 0; }
  footer { text-align: center; color: var(--muted); font-size: 12px; padding: 0 0 40px; }
</style>
</head>
<body>
  <header class="hero"><div class="hero-inner">
    <div class="brand"><img src="/api/branding/favicon" alt="" onerror="this.remove()" />${esc(brand)}</div>
    <div class="bar" aria-hidden="true"></div>
    <h1>What's shipping</h1>
    <p>The latest improvements, as they ship.</p>
  </div></header>
  <main class="wrap">
    ${banner ? `<div class="banner">${esc(banner)}</div>` : ''}
    ${sections}
    ${empty}
  </main>
  <footer>Updated automatically as we ship.</footer>
</body>
</html>`
}

function privatePage(): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Private changelog</title>
<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f6f8fa;color:#59636e}
.box{text-align:center}h1{font-size:22px;color:#1f2328;margin:0 0 8px}p{margin:0;font-size:14px}
@media (prefers-color-scheme: dark){body{background:#0d1117;color:#9198a1}h1{color:#f0f6fc}}</style>
</head><body><div class="box"><h1>This changelog is private</h1>
<p>A valid access token is required to view this page.</p></div></body></html>`
}

// ── PUBLIC router ──

const router = Router()

/** Only a dev/test process may serve the changelog with no gate configured. */
function devOpenAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'development' || env.NODE_ENV === 'test'
}

type ChangelogAccess = { ok: true; public: boolean; devOpen: boolean } | { ok: false; status: 401 | 403 }

/**
 * One gate for the page AND the JSON feed (audit F4, obj 902468). FAILS
 * CLOSED: CHANGELOG_PUBLIC=1 opens it; else a CHANGELOG_TOKEN must match
 * (`?token=`); with neither set only a dev/test process serves it (banner),
 * production answers 403.
 */
export function changelogAccess(req: Request, env: NodeJS.ProcessEnv = process.env): ChangelogAccess {
  if (env.CHANGELOG_PUBLIC === '1') return { ok: true, public: true, devOpen: false }
  const token = env.CHANGELOG_TOKEN
  if (token) {
    const provided = typeof req.query.token === 'string' ? req.query.token : ''
    return provided && safeEqual(provided, token) ? { ok: true, public: false, devOpen: false } : { ok: false, status: 401 }
  }
  return devOpenAllowed(env) ? { ok: true, public: false, devOpen: true } : { ok: false, status: 403 }
}

// Embeddable JSON feed — published entries only. CORS-open ONLY when the
// changelog is public; a private feed needs the same token as the page.
router.get('/feed.json', (req: Request, res: Response) => {
  const access = changelogAccess(req)
  if (!access.ok) {
    res.set('Cache-Control', 'private, no-store')
    res.status(access.status).json({ error: 'This changelog is private' })
    return
  }
  if (access.public) {
    res.set('Access-Control-Allow-Origin', '*')
  } else {
    res.set('Cache-Control', 'private, no-store')
  }
  res.json({ entries: listPublished() })
})

// Server-rendered HTML changelog page.
router.get('/', (req: Request, res: Response) => {
  const access = changelogAccess(req)
  if (!access.ok) {
    return res.status(access.status).type('html').send(privatePage())
  }
  const banner = access.devOpen
    ? 'Dev mode: CHANGELOG_TOKEN is unset, so this page is open. Set CHANGELOG_TOKEN or CHANGELOG_PUBLIC=1 for production.'
    : undefined
  if (!access.public) res.set('Cache-Control', 'private, no-store')

  const entries = listPublished({ limit: 200 })
  res.status(200).type('html').send(renderPage(entries, banner))
})

export default router

// ── INTERNAL router (localhost-only, mounted by lead) ──

export const internalChangelogRouter = Router()

internalChangelogRouter.post('/collect', (req: Request, res: Response) => {
  try {
    const p = req.body as Partial<MergedPRPayload>
    if (!p || !p.repo || !p.prNumber) {
      return res.status(400).json({ error: 'repo and prNumber required' })
    }
    const payload: MergedPRPayload = {
      repo: String(p.repo),
      prNumber: Number(p.prNumber),
      prUrl: String(p.prUrl || ''),
      mergeCommitSha: p.mergeCommitSha ?? null,
      author: p.author ?? null,
      mergedAt: String(p.mergedAt || new Date().toISOString()),
      title: String(p.title || ''),
      body: String(p.body || ''),
      labels: Array.isArray(p.labels) ? p.labels.map(String) : [],
    }
    const { entryId, status } = collectFromMergedPR(payload)
    res.json({ entryId, status })
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

internalChangelogRouter.post('/retranslate/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id)
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'invalid id' })
  const status = translateEntry(id)
  res.json({ entryId: id, status })
})

internalChangelogRouter.get('/entries', (_req: Request, res: Response) => {
  res.json({ entries: listAllEntries() })
})
