// @vitest-environment jsdom
/**
 * Settings → Phone app (obj 902333): a one-time code for the Home Screen app's
 * Connect page, and the connected phones with Remove.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { SettingsPhoneApp } from './SettingsPhoneApp'

let passes: unknown
let calls: Array<{ url: string; method: string }>
let host: HTMLElement
let root: Root

beforeEach(() => {
  calls = []
  passes = { access_in_front: true, service_token: true, passes: [{ id: 7, label: 'iPhone', via: 'code', created_at: '2026-12-05T17:00:00Z', last_used_at: null }] }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ url, method })
    const body = url === '/api/home-screen-app/passes' ? passes
      : url === '/api/home-screen-app/code' ? { code: 'ABCD-EFGH', expires_at: '2026-12-05T17:10:00Z' }
      : { ok: true }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals() })

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
const button = (label: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === label) as HTMLButtonElement

describe('SettingsPhoneApp', () => {
  it('gets a one-time code and lists the connected phones', async () => {
    await act(async () => root.render(<SettingsPhoneApp />))
    await settle()
    expect(host.textContent).toContain('iPhone')
    expect(host.textContent).toContain('Add to Home Screen')
    expect(host.textContent).toContain('Delete it and add it again from a signed-in Safari tab')
    await act(async () => button('Get a code').click())
    await settle()
    expect(host.querySelector('[data-testid="phone-app-code"]')?.textContent).toContain('ABCD-EFGH')
    expect(calls).toContainEqual({ url: '/api/home-screen-app/code', method: 'POST' })
  })

  it('removes a phone', async () => {
    await act(async () => root.render(<SettingsPhoneApp />))
    await settle()
    await act(async () => button('Remove').click())
    await settle()
    expect(calls).toContainEqual({ url: '/api/home-screen-app/passes/7', method: 'DELETE' })
  })

  it('an install not behind Cloudflare Access needs no code', async () => {
    passes = { access_in_front: false, service_token: false, passes: [] }
    await act(async () => root.render(<SettingsPhoneApp />))
    await settle()
    expect(host.textContent).toContain('No code needed')
    expect(button('Get a code')).toBeUndefined()
  })

  it('warns when the Access service token is missing', async () => {
    passes = { access_in_front: true, service_token: false, passes: [] }
    await act(async () => root.render(<SettingsPhoneApp />))
    await settle()
    expect(host.textContent).toContain('service token')
  })
})
