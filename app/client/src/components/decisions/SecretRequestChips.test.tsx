import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { DecisionSecretNeedView, DecisionView } from '@operationkit/shared'
import { SecretRequestChips } from './SecretRequestChips'
import { DecisionSecretSection } from './DecisionSecretForm'
import { render, click, cleanup } from '../../test/render'

// obj 902882 — a secret that is already saved is never asked for again by value:
// "saved but not allowed" shows ONE Allow button and no input; a near name shows
// "saved as <name>"; only a really missing name reads "Needs secret".

type Req = { url: string; method: string }
let requests: Req[] = []

beforeEach(() => {
  requests = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url: String(url), method: init?.method ?? 'GET' })
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
})
afterEach(async () => {
  await cleanup()
  vi.unstubAllGlobals()
})

describe('Blocked work secret chips (obj 902882)', () => {
  it('saved_not_allowed: an Allow button with the alias hint and no value input; the click posts the allow route', async () => {
    const onChanged = vi.fn()
    const { container } = await render(
      <SecretRequestChips
        cardId={902733}
        names={['GHL_PIT', 'GROK_SESSION_COOKIE', 'NEW_KEY']}
        canWithdraw
        canAllow
        bot="Example CTO"
        states={[
          { name: 'GHL_PIT', state: 'saved_not_allowed', alias: 'GHL_PIT_TOKEN' },
          { name: 'GROK_SESSION_COOKIE', state: 'alias', alias: 'SSO' },
          { name: 'NEW_KEY', state: 'missing', alias: null },
        ]}
        onChanged={onChanged}
      />,
    )
    expect(container.querySelector('input')).toBeNull()
    const ghl = container.querySelector('[data-name="GHL_PIT"]')!
    expect(ghl.getAttribute('data-state')).toBe('saved_not_allowed')
    expect(ghl.textContent).toContain('GHL_PIT is already saved')
    expect(ghl.textContent).not.toContain('Needs secret')
    expect(ghl.textContent).toContain('GHL_PIT_TOKEN')
    const allow = ghl.querySelector('[data-testid="secret-request-allow"]') as HTMLButtonElement
    expect(allow.textContent).toBe('Allow Example CTO to use it')

    expect(container.querySelector('[data-name="GROK_SESSION_COOKIE"]')!.textContent).toContain('saved as SSO')
    expect(container.querySelector('[data-name="GROK_SESSION_COOKIE"] [data-testid="secret-request-allow"]')).toBeNull()
    expect(container.querySelector('[data-name="NEW_KEY"]')!.textContent).toContain('Needs secret: NEW_KEY')

    await click(allow)
    expect(requests.some(r => r.method === 'POST' && r.url.endsWith('/objectives/902733/needs-secret/GHL_PIT/allow'))).toBe(true)
    expect(onChanged).toHaveBeenCalled()
    expect(container.querySelector('[data-name="GHL_PIT"]')).toBeNull()
  })

  it('a viewer who may not allow sees the saved state but no button', async () => {
    const { container } = await render(
      <SecretRequestChips cardId={1} names={['GHL_PIT']} canWithdraw={false} states={[{ name: 'GHL_PIT', state: 'saved_not_allowed', alias: null }]} />,
    )
    expect(container.textContent).toContain('GHL_PIT is already saved')
    expect(container.querySelector('[data-testid="secret-request-allow"]')).toBeNull()
  })
})

describe('Decision secret form (obj 902882)', () => {
  const need: DecisionSecretNeedView = {
    source: 'card', name: 'GHL_PIT', label: 'GHL_PIT', instructions: '', scope: 'workspace', kind: 'token',
    fields: [{ key: '', label: 'Value', sensitive: true, optional: false }], store_names: ['GHL_PIT'], existing: [],
    saved: false, tail: null, saved_scope: null, access_state: 'saved_not_allowed', alias: 'GHL_PIT_TOKEN',
  }
  const decision = { id: 5, objective_id: 902733, workspace: 'your-org', secret_needs: [need] } as unknown as DecisionView

  it('a saved name shows Allow, never the masked value form', async () => {
    const { container } = await render(<DecisionSecretSection decision={decision} />)
    expect(container.querySelector('[data-testid="decision-secret-form"]')).toBeNull()
    expect(container.querySelector('input')).toBeNull()
    expect(container.textContent).toContain('GHL_PIT is already saved')
    await click(container.querySelector('[data-testid="decision-secret-allow"]') as HTMLButtonElement)
    expect(requests.some(r => r.method === 'POST' && r.url.endsWith('/objectives/902733/needs-secret/GHL_PIT/allow'))).toBe(true)
    expect(container.textContent).toContain('Allowed.')
  })
})
