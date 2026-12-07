// Test helpers for the bot chat header (obj 902441). Every header action sits
// in the one ⋯ menu now; these open it and pick an item, as a person would.
// Imported by tests only.

async function until(ok: () => boolean, max = 300): Promise<boolean> {
  for (let i = 0; i < max && !ok(); i++) await new Promise(r => setTimeout(r, 0))
  return ok()
}

/** The open menu's item texts. */
export function menuItemTexts(): string[] {
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(i => i.textContent?.trim() ?? '')
}

/** Open the header's ⋯ menu (inside `host`) and return its item texts. */
export async function openHeaderMenu(host: ParentNode): Promise<string[]> {
  const more = host.querySelector<HTMLButtonElement>('[data-testid="bot-header-more"]')
  if (!more) throw new Error('no More menu in the bot header')
  if (!document.querySelector('[role="menu"]')) more.click()
  if (!(await until(() => !!document.querySelector('[role="menuitem"]')))) throw new Error('the More menu did not open')
  return menuItemTexts()
}

/** Open the header's ⋯ menu and click the item whose text matches. */
export async function pickHeaderMenuItem(host: ParentNode, text: string | RegExp): Promise<void> {
  await openHeaderMenu(host)
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  const hit = items.find(i => {
    const t = i.textContent?.trim() ?? ''
    return typeof text === 'string' ? t === text : text.test(t)
  })
  if (!hit) throw new Error(`no menu item ${String(text)} in: ${items.map(i => i.textContent?.trim()).join(' | ')}`)
  hit.click()
  await until(() => !document.querySelector('[role="menuitem"]'), 50)
}

/** An empty GET /agents/:slug/work answer, for tests that open the Work panel's Runs tab. */
export function emptyWorkView(slug: string) {
  return {
    slug,
    owner_token: `bot:${slug}`,
    workspaces: ['ops'],
    groups: { running: [], review: [], queued: [], done: [] },
    counts: { running: 0, review: 0, queued: 0, done: 0, needs_you: 0 },
    state: 'idle',
    line: 'Idle',
  }
}
