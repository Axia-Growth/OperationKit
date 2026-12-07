/* The phone / foldable media queries (obj 902317). Plain strings with no imports, so
   tailwind.config.ts can load them for the `fold:` and `short:` variants. What they mean:
   lib/foldLayout.ts. */

/** Opened flat / spanning two screens: list left, detail right. */
export const FOLD_TWO_PANE_QUERY =
  '(horizontal-viewport-segments: 2), (min-width: 840px) and (max-width: 1199px) and (max-height: 800px) and (orientation: landscape)'

/** A short phone-sized screen (a foldable's outer screen, a phone in a split view). */
export const SHORT_PHONE_QUERY = '(max-width: 639px) and (max-height: 720px)'

/** Phone, foldable and tablet widths (obj 902375): a list page drills in. Below
    Tailwind's `xl` (1280px), so `xl:` classes are the wide split. */
export const DRILL_IN_QUERY = '(max-width: 1279px)'
