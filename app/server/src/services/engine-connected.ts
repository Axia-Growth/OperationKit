/**
 * Seat-gated engine check (obj 901948), in a module with NO imports so it can
 * never sit inside an import cycle: the account router registers the real
 * check at load, and the model registry reads it. Until something registers
 * (bare test DB, a one-off script), every gated engine reads as NOT connected,
 * so Gemini 4 Neon stays out of the pickers — fail closed.
 */
export type GatedEngine = 'antigravity'

let check: (engine: GatedEngine) => boolean = () => false

export function registerEngineConnectedCheck(fn: (engine: GatedEngine) => boolean): void {
  check = fn
}

export function engineConnected(engine: GatedEngine): boolean {
  try { return check(engine) } catch { return false }
}
