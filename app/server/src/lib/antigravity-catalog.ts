/**
 * Seed catalog for the `antigravity` engine (Gemini 4 Neon). Pure data, ZERO
 * imports (obj 902473, audit F9): `db/schema/models.ts` reads this at boot, and
 * pulling it from `services/antigravity-engine.ts` used to drag that service's
 * import graph into `db/index.ts`, which created a TDZ error in models.ts.
 * Keep this file import-free.
 *
 * The Neon rows the registry carries before any seat is connected. They stay
 * OUT of every picker until a Google subscription seat is signed in (see
 * listEnabledModels), and the first `agy models` run after sign-in replaces
 * them with what that subscription actually offers.
 */
export const ANTIGRAVITY_SEED_MODELS: readonly { id: string; label: string; sort_order: number }[] = [
  { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (low)', sort_order: 60 },
  { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (medium)', sort_order: 61 },
  { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (high)', sort_order: 62 },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (xhigh)', sort_order: 63 },
]
