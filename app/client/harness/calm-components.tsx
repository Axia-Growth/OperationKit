/**
 * Fixture harness for the Calm components preview (obj 902310).
 *
 * Not part of the app bundle — `vite build` builds from index.html only. It
 * mounts the same <PreviewComponents /> the app serves at /preview/components,
 * without the sign-in gate, so it can be screenshotted:
 *
 *   npx vite --port 5199  →  http://localhost:5199/harness/calm-components.html?theme=dark
 *   (&view=light|dark|clay|clay-dark shows one theme only)
 */
import { createRoot } from 'react-dom/client'
import '../src/index.css'
import { PreviewComponents } from '../src/preview/PreviewComponents'
import { invalidateBranding, DEFAULT_BRANDING } from '../src/hooks/useBranding'
import icon from '../src/assets/brand/icon.svg'
import iconDark from '../src/assets/brand/icon-dark.svg'
import wordmark from '../src/assets/brand/wordmark.svg'
import wordmarkDark from '../src/assets/brand/wordmark-dark.svg'
import stacked from '../src/assets/brand/stacked.svg'
import stackedDark from '../src/assets/brand/stacked-dark.svg'

// Seed the branding cache (no /api/branding call: no server is involved).
void invalidateBranding({
  ...DEFAULT_BRANDING,
  icon_url: icon, icon_dark_url: iconDark, wordmark_url: wordmark, wordmark_dark_url: wordmarkDark,
  stacked_url: stacked, stacked_dark_url: stackedDark,
})

const view = new URLSearchParams(location.search).get('view')
if (view) history.replaceState(null, '', `${location.pathname}?theme=${view}`)

createRoot(document.getElementById('root')!).render(<PreviewComponents />)
