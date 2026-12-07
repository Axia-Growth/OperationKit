/**
 * Safe-area insets for the app shell (obj 902333).
 *
 * index.html sets `viewport-fit=cover`, so on an iPhone (and a foldable, open
 * or closed, upright or on its side) the page runs edge to edge and these
 * `env()` values say how much of each edge the notch, rounded corners and home
 * indicator cover. Without viewport-fit=cover they are all 0. The shell pads
 * by them so nothing sits under the hardware; a fold or a rotation changes
 * them and the browser re-lays the page out with no script involved.
 */
import type { CSSProperties } from 'react'

export const SAFE_TOP = 'env(safe-area-inset-top)'
export const SAFE_BOTTOM = 'env(safe-area-inset-bottom)'
export const SAFE_LEFT = 'env(safe-area-inset-left)'
export const SAFE_RIGHT = 'env(safe-area-inset-right)'

/** Left/right padding for the whole shell and the fixed bottom bar (landscape notch, rounded corners). */
export const SHELL_SIDE_INSETS: CSSProperties = { paddingLeft: SAFE_LEFT, paddingRight: SAFE_RIGHT }
