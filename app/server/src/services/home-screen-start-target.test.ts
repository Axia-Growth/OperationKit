/**
 * `/api/pwa/start?next=` is a lookup key, never the redirect text (obj 902562,
 * CodeQL js/server-side-unvalidated-url-redirection).
 */
import { describe, expect, it } from 'vitest'
import { buildStartRouteTable, resolveStartTarget, startRouteTable } from './home-screen-start-target.js'
import { loadAppMap } from './agent-chat/app-routes-tool.js'

const isSameOriginPath = (p: string) => p.startsWith('/') && !p.startsWith('//') && !p.includes('\\') && !/[\r\n]/.test(p)

describe('resolveStartTarget: known pages', () => {
  it('keeps the pages the app reloads into, rebuilt from the table', () => {
    expect(resolveStartTarget('/')).toBe('/')
    expect(resolveStartTarget('/o/42')).toBe('/o/42')
    expect(resolveStartTarget('/o/42/')).toBe('/o/42')
    expect(resolveStartTarget('/o/42?tab=chat')).toBe('/o/42?tab=chat')
    expect(resolveStartTarget('/w/operationkit')).toBe('/w/operationkit')
    expect(resolveStartTarget('/chat/operation-kit-dev')).toBe('/chat/operation-kit-dev')
    expect(resolveStartTarget('/loops/7')).toBe('/loops/7')
    expect(resolveStartTarget('/settings/phone-app')).toBe('/settings/phone-app')
    expect(resolveStartTarget('/needs-you?decision=12')).toBe('/needs-you?decision=12')
    expect(resolveStartTarget('/jobs#host-cron')).toBe('/jobs#host-cron')
    expect(resolveStartTarget('/knowledge/calls')).toBe('/knowledge/calls')
  })

  it('an old URL goes straight to the page the client would redirect it to', () => {
    expect(resolveStartTarget('/docs')).toBe('/knowledge')
    expect(resolveStartTarget('/loops')).toBe('/feed')
    expect(resolveStartTarget('/settings/seats')).toBe('/settings/models')
    expect(resolveStartTarget('/agent-templates')).toBe('/agents?tab=templates')
  })

  it('the query string is re-encoded, the anchor kept only when plain', () => {
    expect(resolveStartTarget('/o/42?tab=a%20b&x=%2F%2Fevil.com')).toBe('/o/42?tab=a+b&x=%2F%2Fevil.com')
    expect(resolveStartTarget('/o/42#a"><script>')).toBe('/o/42')
  })
})

describe('resolveStartTarget: hostile or unknown values land on /', () => {
  const HOSTILE = [
    '//evil.com', '///evil.com', '/\\evil.com', '\\\\evil.com', '/\\/evil.com',
    'https://evil.com', 'http://evil.com/o/1', 'javascript:alert(1)', 'evil.com', '',
    '/o/42\r\nSet-Cookie: x=1', '/o/42\nLocation: //evil.com', '/o/4\t2', '/o/42%0d%0aSet-Cookie:x',
    '%2F%2Fevil.com', '/%2F%2Fevil.com', '/%2fevil.com', '/%5Cevil.com', '/o/%2e%2e/%2e%2e/evil',
    '/o/..%2F..%2Fevil.com', '/./evil.com', '/o/0', '/o/01', '/o/12345678901', '/o/abc', '/o/-1',
    '/chat/../../evil', '/chat/.hidden', '/w/a%2Fb', '/api/pwa/start', '/api/auth/me', '/api',
    '/no-such-page', '/settings/no-such-tab', '/o/42/extra', '/' + 'a'.repeat(600),
  ]
  for (const bad of HOSTILE) {
    it(`${JSON.stringify(bad).slice(0, 60)} → /`, () => {
      expect(resolveStartTarget(bad)).toBe('/')
    })
  }

  it('non-strings → /', () => {
    for (const bad of [undefined, null, 42, ['/o/1'], { toString: () => '/o/1' }]) expect(resolveStartTarget(bad)).toBe('/')
  })

  it('random input never produces anything but a same-origin path from the table', () => {
    const alphabet = ['/', '\\', ':', '.', '%', '2', 'F', 'f', '5', 'C', 'o', 'w', '4', '?', '#', '&', '=', ' ', '\r', '\n', 'e', 'v', 'i', 'l', '@', 'h', 't', 'p', 's']
    let seed = 902562
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed }
    for (let n = 0; n < 5000; n++) {
      let s = rnd() % 2 ? '/' : ''
      const len = rnd() % 24
      for (let i = 0; i < len; i++) s += alphabet[rnd() % alphabet.length]
      const out = resolveStartTarget(s)
      expect(isSameOriginPath(out)).toBe(true)
      expect(new URL(out, 'https://app.example').origin).toBe('https://app.example')
    }
  })
})

describe('the table', () => {
  it('is built from every fixed page and redirect in the generated app map', () => {
    const map = loadAppMap()
    const rows = startRouteTable()
    expect(rows.length).toBe(buildStartRouteTable(map).length)
    for (const page of map.pages) {
      if (page.path.includes(':') || page.path.includes('*')) continue
      expect(resolveStartTarget(page.path)).toBe(page.path)
    }
  })
})
