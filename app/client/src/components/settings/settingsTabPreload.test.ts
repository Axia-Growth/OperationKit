import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { SETTINGS_TAB_LOADERS, isSettingsTabLoaded, preloadSettingsTab, preloadSettingsTabsWhenIdle, resetSettingsTabPreloads } from './settingsTabPreload'

const SRC = path.resolve(__dirname, '../..')
const APP = readFileSync(path.join(SRC, 'App.tsx'), 'utf8')
const SELF = readFileSync(path.join(__dirname, 'settingsTabPreload.ts'), 'utf8')

describe('settingsTabPreload (obj 902550)', () => {
  const saved = { ...SETTINGS_TAB_LOADERS }
  afterEach(() => {
    Object.assign(SETTINGS_TAB_LOADERS, saved)
    resetSettingsTabPreloads()
    vi.useRealTimers()
  })

  it('has a loader for every Settings tab route in App.tsx, importing the same module as its lazy()', () => {
    const block = APP.slice(APP.indexOf('<Route path="/settings"'), APP.indexOf('</Route>', APP.indexOf('<Route path="/settings"')))
    const routes = [...block.matchAll(/<Route path="([\w-]+)" element={<(\w+)[\s/>]/g)].filter(m => m[2] !== 'Navigate')
    expect(routes.length).toBeGreaterThanOrEqual(10)
    for (const [, key, comp] of routes) {
      expect(SETTINGS_TAB_LOADERS[key], key).toBeTypeOf('function')
      const appSpec = new RegExp(`const ${comp} = lazy\\(\\(\\) => import\\('([^']+)'\\)`).exec(APP)?.[1]
      expect(appSpec, comp).toBeTruthy()
      // App.tsx is in src/, this module in src/components/settings/: same file either way.
      const fromApp = path.resolve(SRC, appSpec!)
      const ownSpec = new RegExp(`'${key}': \\(\\) => import\\('([^']+)'\\)|\\b${key}: \\(\\) => import\\('([^']+)'\\)`).exec(SELF)
      const spec = ownSpec?.[1] ?? ownSpec?.[2]
      expect(spec, key).toBeTruthy()
      expect(path.resolve(__dirname, spec!), key).toBe(fromApp)
    }
  })

  it('fetches a tab once however often it is hovered', async () => {
    const load = vi.fn(() => Promise.resolve({}))
    SETTINGS_TAB_LOADERS.email = load
    expect(isSettingsTabLoaded('email')).toBe(false)
    await preloadSettingsTab('email')
    expect(isSettingsTabLoaded('email')).toBe(true)
    await preloadSettingsTab('email')
    expect(load).toHaveBeenCalledTimes(1)
    expect(preloadSettingsTab('no-such-tab')).toBeUndefined()
  })

  it('forgets a failed fetch so the next hover tries again', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({})
    SETTINGS_TAB_LOADERS.email = load
    await expect(preloadSettingsTab('email')).rejects.toThrow('offline')
    expect(isSettingsTabLoaded('email')).toBe(false)
    await preloadSettingsTab('email')
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('preloads the given tabs when idle, and the cleanup cancels it', () => {
    vi.useFakeTimers()
    const a = vi.fn(() => Promise.resolve({}))
    const b = vi.fn(() => Promise.resolve({}))
    SETTINGS_TAB_LOADERS.email = a
    SETTINGS_TAB_LOADERS.branding = b
    preloadSettingsTabsWhenIdle(['email', 'branding'])
    expect(a).not.toHaveBeenCalled()
    vi.runAllTimers()
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).toHaveBeenCalledTimes(1)

    resetSettingsTabPreloads()
    const cancel = preloadSettingsTabsWhenIdle(['email'])
    cancel()
    vi.runAllTimers()
    expect(a).toHaveBeenCalledTimes(1)
  })
})
