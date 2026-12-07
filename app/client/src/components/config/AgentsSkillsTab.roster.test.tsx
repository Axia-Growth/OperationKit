// @vitest-environment jsdom
/**
 * obj 900684 — the roster on Bots & skills → Registry must show agents that
 * are not flat persona files. The built-in Knowledge Base Setup agent ships as a
 * chat-agent folder outside the agents dir, so the old file-only roster never
 * listed it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'

async function flush() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
  }
}

/* Wait for the rendered outcome, not a tick count: a click or Back here
   commits as a react-router navigation that React time-slices by the wall
   clock, so on a loaded runner it can take more macrotasks than any fixed
   flush() (same fix as AgentsPage.test.tsx, PR 1060). Every iteration — the
   first included — force-flushes any passive effect React left pending from
   the previous commit before checking: flushSync only drains the
   synchronous render, not a deferred useEffect, so a condition that is
   already true from render alone (e.g. a note taken straight from props)
   can pass BEFORE that pending effect's own state updates have landed,
   leaving them to land later and stomp on whatever the test does next. */
async function until(ok: () => boolean, max = 400) {
  for (let i = 0; i < max; i++) {
    await new Promise(r => setTimeout(r, 0))
    flushSync(() => {})
    if (ok()) return
  }
}

const base = { size: 100, modifiedAt: null, assignable: false, kind: 'routing-only' as const, file_path: null, definition: null, open_href: null, pack: null, note: null }
const ROSTER = {
  agents: [
    { ...base, id: 'persona:cto', name: 'cto', filename: 'cto.md', slug: 'cto', label: 'CTO', kind: 'executive' as const, assignable: true, source: 'persona', file_path: 'agents/cto.md', description: '' },
    { ...base, id: 'builtin:kb-setup', name: 'Knowledge Base Setup', filename: '', slug: 'kb-setup', label: 'Knowledge Base Setup', source: 'builtin', description: 'Sets up your knowledge base.', definition: '---\nname: Knowledge Base Setup\n---\nYou are the Knowledge Base Setup agent.', open_href: '/chat/kb-setup', note: 'Ships with the app.' },
    { ...base, id: 'starter-pack:kb-librarian', name: 'kb librarian', filename: '', slug: 'kb-librarian', label: 'Librarian', source: 'starter-pack', description: 'Keeps the KB organized.', definition: '# Agent: Librarian', pack: { id: 'knowledge-import', name: 'Knowledge base file import', enabled: false }, note: 'Comes with the "Knowledge base file import" starter pack, which is switched off on this install.' },
  ],
  skills: [
    { name: 'outreach', dirname: 'outreach', description: 'Outbound', size: 10, fileCount: 1, parent: null },
    { name: 'outreach/cold-email', dirname: 'outreach/cold-email', description: 'Cold', size: 10, fileCount: 1, parent: 'outreach' },
  ],
}

const get = vi.fn(async (url: string) => {
  if (url === '/admin/agents') return ROSTER
  if (url === '/admin/skill-graph') return {}
  if (url.startsWith('/admin/file')) return { content: 'persona body' }
  throw new Error(url)
})
vi.mock('../../lib/api', () => ({ api: { get: (u: string) => get(u) } }))

import { AgentsSkillsTab, agentForSlug, type AgentInfo } from './AgentsSkillsTab'

let container: HTMLElement
let root: Root
beforeEach(() => {
  get.mockClear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  flushSync(() => root.unmount())
  container.remove()
})

const buttonWith = (text: string) =>
  Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes(text))!

const radioWith = (text: string) =>
  Array.from(container.querySelectorAll<HTMLElement>('[role="radio"]')).find(b => b.textContent?.startsWith(text))!

describe('AgentsSkillsTab roster (obj 900684)', () => {
  it('lists the built-in Knowledge Base Setup agent and the starter-pack Librarian', async () => {
    flushSync(() => root.render(<MemoryRouter><AgentsSkillsTab /></MemoryRouter>))
    // Bots / Skills is a SegmentedControl filter since obj 900807 (label + count).
    await until(() => radioWith('Bots')?.textContent === 'Bots3')
    expect(radioWith('Bots').textContent).toBe('Bots3')
    expect(container.textContent).toContain('Knowledge Base Setup')
    expect(container.textContent).toContain('Built-in')
    expect(container.textContent).toContain('Librarian')
    expect(container.textContent).toContain('Starter pack')
  })

  it('shows the inline definition, the reason note and a Bots link without a file read', async () => {
    flushSync(() => root.render(<MemoryRouter><AgentsSkillsTab /></MemoryRouter>))
    await until(() => !!buttonWith('Knowledge Base Setup'))
    flushSync(() => buttonWith('Knowledge Base Setup').click())
    await until(() => !!container.querySelector('[data-testid="agent-note"]')?.textContent?.includes('Ships with the app'))
    expect(container.querySelector('[data-testid="agent-note"]')?.textContent).toContain('Ships with the app')
    expect(container.querySelector('a[href="/chat/kb-setup"]')).not.toBeNull()
    // The agent-note text above comes straight from the selected agent's static
    // data, so it is already correct the moment the selection commits — but the
    // effect that loads THIS agent's file content (a.definition here) is a
    // separate, later pass, and it also resets showFile to false as it starts.
    // A single click can land in the gap and be wiped out, so keep clicking
    // "View definition" (a no-op once it is already open) until the file body
    // text that only that effect can produce is actually on the screen.
    await until(() => {
      if (container.textContent?.includes('You are the Knowledge Base Setup agent.')) return true
      const toggle = buttonWith('View definition')
      if (toggle) flushSync(() => toggle.click())
      return false
    })
    expect(container.textContent).toContain('You are the Knowledge Base Setup agent.')
    expect(get.mock.calls.some(([u]) => String(u).startsWith('/admin/file'))).toBe(false)
  })

  it('explains why the Librarian is not active', async () => {
    flushSync(() => root.render(<MemoryRouter><AgentsSkillsTab /></MemoryRouter>))
    await until(() => !!buttonWith('Librarian'))
    flushSync(() => buttonWith('Librarian').click())
    await until(() => /switched off/.test(container.querySelector('[data-testid="agent-note"]')?.textContent ?? ''))
    expect(container.querySelector('[data-testid="agent-note"]')?.textContent).toMatch(/switched off/)
  })

  it('lists sub-skills under their parent', async () => {
    flushSync(() => root.render(<MemoryRouter><AgentsSkillsTab /></MemoryRouter>))
    await until(() => !!radioWith('Skill files'))
    flushSync(() => radioWith('Skill files').click())
    await until(() => !!container.textContent?.includes('Sub-skill'))
    expect(container.textContent).toContain('Sub-skill')
  })

  it('a slug cross-link prefers the persona file', () => {
    const list = [
      { slug: 'x', source: 'chat', id: 'chat:x' },
      { slug: 'x', source: 'persona', id: 'persona:x' },
    ] as AgentInfo[]
    expect(agentForSlug(list, 'x')?.id).toBe('persona:x')
  })
})

/* obj 902414 — below 1280px the roster drills in like Bots, Needs you and the
   Feed: the list alone, a picked bot or skill file full-width with Back, the
   open one in the URL (?bot= / ?skill=) so the browser's Back returns to the
   list, and a link to one that is gone shows the list with a note. jsdom does
   no layout, so the widths are asserted through the classes that decide them:
   below xl a hidden pane carries `hidden` (and `xl:block` for the wide split). */
describe('AgentsSkillsTab drill-in below 1280px (obj 902414)', () => {
  let where: { search: string; state: unknown }
  let go: (d: number) => void
  function Probe() {
    const loc = useLocation()
    where = { search: loc.search, state: loc.state }
    const navigate = useNavigate()
    go = d => { void navigate(d) }
    return null
  }
  async function mountAt(entries: string[]) {
    flushSync(() => root.render(
      <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
        <Probe />
        <Routes><Route path="/agents" element={<AgentsSkillsTab />} /></Routes>
      </MemoryRouter>,
    ))
    await flush()
  }
  const list = () => container.querySelector('[data-testid="roster-list"]') as HTMLElement
  const detail = () => container.querySelector('[data-testid="roster-detail"]') as HTMLElement
  const back = () => container.querySelector('[data-testid="roster-back"]') as HTMLButtonElement
  const classes = (el: HTMLElement) => el.className.split(/\s+/)

  it('shows the list alone below 1280px and the split from 1280px', async () => {
    await mountAt(['/agents'])
    expect(classes(list())).toContain('block')
    expect(classes(detail())).toEqual(expect.arrayContaining(['hidden', 'xl:block']))
    expect(container.querySelector('[data-testid="roster"]')!.className).toContain('xl:grid-cols-[320px_minmax(0,1fr)]')
    expect(container.querySelector('[data-testid="roster"]')!.className).not.toContain('lg:grid-cols')
  })

  it('a row opens the bot full-width with the list hidden, ?bot=<id> in the URL, and Back returns to the list', async () => {
    await mountAt(['/agents'])
    flushSync(() => buttonWith('Knowledge Base Setup').click())
    await until(() => where.search === '?bot=builtin%3Akb-setup' && classes(list()).includes('hidden') && !classes(detail()).includes('hidden'))
    expect(where.search).toBe('?bot=builtin%3Akb-setup')
    expect(where.state).toEqual({ fromList: true })
    expect(classes(list())).toEqual(expect.arrayContaining(['hidden', 'xl:block']))
    expect(classes(detail())).toContain('block')
    expect(classes(detail())).not.toContain('hidden')
    // Back is the first thing in the detail header, and only below 1280px.
    const head = detail().querySelector('.space-y-4')!
    expect(head.firstElementChild).toBe(back())
    expect(back().className).toContain('xl:hidden')
    expect(container.querySelector('[data-testid="agent-note"]')?.textContent).toContain('Ships with the app')
    flushSync(() => back().click())
    await until(() => where.search === '' && !classes(list()).includes('hidden'))
    expect(where.search).toBe('')
    expect(classes(list())).not.toContain('hidden')
  })

  it('the browser Back goes from a skill file to the list', async () => {
    await mountAt(['/agents'])
    flushSync(() => radioWith('Skill files').click())
    flushSync(() => buttonWith('Outbound').click())
    await until(() => where.search === '?skill=outreach' && get.mock.calls.some(([u]) => String(u).includes('skills%2Foutreach%2FSKILL.md')))
    expect(where.search).toBe('?skill=outreach')
    expect(get.mock.calls.some(([u]) => String(u) === `/admin/file?path=${encodeURIComponent('skills/outreach/SKILL.md')}`)).toBe(true)
    go(-1)
    await until(() => where.search === '' && classes(detail()).includes('hidden'))
    expect(where.search).toBe('')
    expect(classes(detail())).toContain('hidden')
  })

  it('a deep link opens that bot; Back from a link replaces it with the list', async () => {
    await mountAt(['/agents?bot=starter-pack%3Akb-librarian'])
    await until(() => /switched off/.test(container.querySelector('[data-testid="agent-note"]')?.textContent ?? '') && classes(list()).includes('hidden'))
    expect(container.querySelector('[data-testid="agent-note"]')?.textContent).toMatch(/switched off/)
    expect(classes(list())).toContain('hidden')
    flushSync(() => back().click())
    await until(() => where.search === '' && !classes(list()).includes('hidden'))
    expect(where.search).toBe('')
    expect(classes(list())).not.toContain('hidden')
  })

  it('a link to a bot that is gone shows the list with a short note', async () => {
    await mountAt(['/agents?bot=persona%3Agone'])
    await until(() => where.search === '' && !!container.querySelector('[data-testid="roster-notice"]') && !classes(list()).includes('hidden'))
    expect(where.search).toBe('')
    expect(container.querySelector('[data-testid="roster-notice"]')?.textContent).toContain('That bot or skill file is not on this install any more.')
    expect(classes(list())).not.toContain('hidden')
  })
})
