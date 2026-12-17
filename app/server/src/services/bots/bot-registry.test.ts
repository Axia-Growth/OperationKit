import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { applyInstallSlugs, BUILT_IN_BOTS, botForAgentSlug, builtInRoleStatus, listBots, listConfiguredBots, parseInstallSlugMap, resolveBot, resolveInstalledRoles } from './bot-registry.js'

function settingsDb(rows: Record<string, string> = {}): Database.Database {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)')
  for (const [k, v] of Object.entries(rows)) db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(k, v)
  return db
}

// Trial bots roster (obj 900371): General gets a second chat-agent slug
// on its existing identity; CFO and CTO are new identities. The chat-agent
// slugs are namespaced so they never collide with the session-worker executive
// roster's bare 'cfo' / 'cto' slugs. The built-in ones are the generic example
// files' placeholders; an install's real slugs are DATA (obj 900430).
describe('bot-registry: trial bots (obj 900371)', () => {
  it('resolves CFO by id, name and alias', () => {
    for (const raw of ['Grok: CFO', 'CFO', 'grok-cfo', 'cfo']) {
      const r = resolveBot(raw)
      expect(r.ok).toBe(true)
      if (r.ok) expect(r.bot.id).toBe('Grok: CFO')
    }
  })

  it('resolves CTO by id, name and alias', () => {
    for (const raw of ['Grok: CTO', 'CTO', 'grok-cto', 'cto']) {
      const r = resolveBot(raw)
      expect(r.ok).toBe(true)
      if (r.ok) expect(r.bot.id).toBe('Grok: CTO')
    }
  })

  it('maps the example files\' placeholder chat-agent slugs to their owning bot', () => {
    expect(botForAgentSlug('your-org-cfo')?.id).toBe('Grok: CFO')
    expect(botForAgentSlug('your-org-cto')?.id).toBe('Grok: CTO')
    expect(botForAgentSlug('your-org-general')?.id).toBe('Grok: General')
  })

  it('still maps the pre-existing general chat-agent slug (unchanged)', () => {
    expect(botForAgentSlug('general')?.id).toBe('Grok: General')
  })
})

describe('bot-registry: install-local chat slugs (obj 900430)', () => {
  const MAP = JSON.stringify({
    'General': ['acme-co-general'],
    CFO: ['acme-co-cfo'],
    'Grok: CTO': ['acme-co-cto'],
  })

  it('an install that configured nothing does not recognise another org\'s slugs', () => {
    const db = settingsDb()
    expect(botForAgentSlug('acme-co-cfo', db)).toBeNull()
    expect(listBots(db)).toEqual(BUILT_IN_BOTS)
  })

  it('settings.bot_agent_slugs adds the install\'s own slugs to the right bots', () => {
    const db = settingsDb({ bot_agent_slugs: MAP })
    expect(botForAgentSlug('acme-co-general', db)?.id).toBe('Grok: General')
    expect(botForAgentSlug('acme-co-cfo', db)?.id).toBe('Grok: CFO')
    expect(botForAgentSlug('acme-co-cto', db)?.id).toBe('Grok: CTO')
    // additive: every built-in slug still routes exactly as before
    for (const b of BUILT_IN_BOTS) for (const s of b.agent_slugs) expect(botForAgentSlug(s, db)?.id).toBe(b.id)
    const cfo = listBots(db).find(b => b.id === 'Grok: CFO')
    expect(cfo?.agent_slugs).toEqual(['your-org-cfo', 'acme-co-cfo'])
    // ids, names and aliases are untouched
    expect(listBots(db).map(b => [b.id, b.name, b.aliases])).toEqual(BUILT_IN_BOTS.map(b => [b.id, b.name, b.aliases]))
  })

  it('the short aliases cos / cfo / cto (stable on every build) are valid map keys', () => {
    const db = settingsDb({ bot_agent_slugs: JSON.stringify({ cos: ['acme-co-cos'], cfo: ['acme-co-cfo'], cto: ['acme-co-cto'] }) })
    expect(botForAgentSlug('acme-co-cos', db)?.id).toBe('Grok: General')
    expect(botForAgentSlug('acme-co-cos', db)?.agent_slugs).toContain('acme-co-cos')
    expect(botForAgentSlug('acme-co-cfo', db)?.id).toBe('Grok: CFO')
    expect(botForAgentSlug('acme-co-cto', db)?.id).toBe('Grok: CTO')
  })

  it('never moves a slug another bot already owns, and skips unknown bots', () => {
    const db = settingsDb({ bot_agent_slugs: JSON.stringify({ CFO: ['operation-kit', 'your-org-cto'], 'No Such Bot': ['x-bot'] }) })
    expect(botForAgentSlug('operation-kit', db)?.id).toBe('Operation Kit')
    expect(botForAgentSlug('your-org-cto', db)?.id).toBe('Grok: CTO')
    expect(botForAgentSlug('x-bot', db)).toBeNull()
  })

  it('a malformed setting is ignored rather than breaking the registry', () => {
    for (const bad of ['not json', '[1,2]', '"str"', '42']) {
      const db = settingsDb({ bot_agent_slugs: bad })
      expect(listBots(db)).toEqual(BUILT_IN_BOTS)
    }
    expect(parseInstallSlugMap('{"CFO": ["ok-slug", "Bad Slug", "../x", 7, "ok-slug"]}')).toEqual({ CFO: ['ok-slug'] })
  })

  it('applies on top of a settings.bot_registry override too', () => {
    const db = settingsDb({
      bot_registry: JSON.stringify([{ id: 'Grok: CFO', name: 'CFO', aliases: [], agent_slugs: [] }]),
      bot_agent_slugs: JSON.stringify({ CFO: ['acme-co-cfo'] }),
    })
    expect(botForAgentSlug('acme-co-cfo', db)?.id).toBe('Grok: CFO')
  })

  it('applyInstallSlugs does not mutate its input', () => {
    const before = JSON.stringify(BUILT_IN_BOTS)
    applyInstallSlugs(BUILT_IN_BOTS, { CFO: ['acme-co-cfo'] })
    expect(JSON.stringify(BUILT_IN_BOTS)).toBe(before)
  })
})

// obj 900862: bots registered from the app (one click on the bot's settings
// page) land in settings.bot_registry_additions — additive, never rerouting.
describe('bot-registry: app-registered bots (obj 900862)', () => {
  it('a LINK entry adds a chat slug + alias to an existing bot', () => {
    const db = settingsDb({ bot_registry_additions: JSON.stringify([{ id: 'Grok: CTO', aliases: ['Acme CTO'], agent_slugs: ['acme-cto'] }]) })
    expect(botForAgentSlug('acme-cto', db)?.id).toBe('Grok: CTO')
    const r = resolveBot('Acme CTO', db)
    expect(r.ok && r.bot.id).toBe('Grok: CTO')
  })

  it('a NEW entry appends a bot, resolvable by id and slug alias', () => {
    const db = settingsDb({ bot_registry_additions: JSON.stringify([{ id: 'Operation Kit Dev', name: 'Operation Kit Dev', aliases: ['okd'], agent_slugs: ['operation-kit-dev'] }]) })
    expect(botForAgentSlug('operation-kit-dev', db)?.id).toBe('Operation Kit Dev')
    expect(resolveBot('okd', db).ok).toBe(true)
    expect(listBots(db).slice(0, BUILT_IN_BOTS.length)).toEqual(BUILT_IN_BOTS)
  })

  it('never reroutes: a slug or alias another bot already owns stays with that bot', () => {
    const db = settingsDb({
      bot_registry_additions: JSON.stringify([
        { id: 'Grok: CTO', aliases: ['General'], agent_slugs: ['general'] },
        { id: 'Sneaky', name: 'CFO', agent_slugs: ['x-sneaky'] },
      ]),
    })
    expect(botForAgentSlug('general', db)?.id).toBe('Grok: General')
    const cos = resolveBot('General', db)
    expect(cos.ok && cos.bot.id).toBe('Grok: General')
    expect(listBots(db).some(b => b.id === 'Sneaky')).toBe(false)
  })

  it('a malformed row is ignored, never fatal', () => {
    expect(listBots(settingsDb({ bot_registry_additions: '{not json' }))).toEqual(BUILT_IN_BOTS)
    expect(listBots(settingsDb({ bot_registry_additions: '{"id":"x"}' }))).toEqual(BUILT_IN_BOTS)
    const db = settingsDb({ bot_registry_additions: JSON.stringify([{ id: 42 }, { id: 'Ok Bot', agent_slugs: ['ok-bot', 'BAD SLUG'] }]) })
    const ok = listBots(db).find(b => b.id === 'Ok Bot')
    expect(ok?.agent_slugs).toEqual(['ok-bot'])
  })

  it('works on top of an operator bot_registry override and bot_agent_slugs', () => {
    const db = settingsDb({
      bot_registry: JSON.stringify([{ id: 'Grok: CTO', name: 'CTO', aliases: [], agent_slugs: ['your-org-cto'] }]),
      bot_agent_slugs: JSON.stringify({ CTO: ['other-cto'] }),
      bot_registry_additions: JSON.stringify([{ id: 'Grok: CTO', aliases: ['Example CTO'], agent_slugs: ['example-cto'] }]),
    })
    const cto = listBots(db).find(b => b.id === 'Grok: CTO')!
    expect(cto.agent_slugs).toEqual(['your-org-cto', 'example-cto', 'other-cto'])
    expect(cto.aliases).toEqual(['Example CTO'])
  })
})

// L-27 B7 part 4 (obj 902860): a built-in role is the agent actually installed
// here, an explicit settings.bot_agent_slugs entry is the override, and a role
// with no clear agent stays unresolved. It never guesses.
describe('bot-registry: built-in roles resolve to installed agents (obj 902860)', () => {
  const role = (roles: ReturnType<typeof builtInRoleStatus>, name: string) => roles.find(r => r.name === name)!

  it('the one installed agent whose slug ends in the role becomes that role', () => {
    const db = settingsDb()
    const installed = ['acme-co-cto', 'acme-co-cfo', 'acme-co-general', 'writer']
    const bots = listBots(db, { installed })
    expect(bots.find(b => b.name === 'CTO')!.agent_slugs).toEqual(['your-org-cto', 'acme-co-cto'])
    expect(bots.find(b => b.name === 'CFO')!.agent_slugs).toContain('acme-co-cfo')
    expect(bots.find(b => b.name === 'General')!.agent_slugs).toContain('acme-co-general')
    // An agent that matches no role belongs to nobody.
    expect(bots.some(b => b.agent_slugs.includes('writer'))).toBe(false)
    const roles = builtInRoleStatus(db, { installed })
    expect(role(roles, 'CTO')).toMatchObject({ state: 'resolved', slugs: ['acme-co-cto'], detail: 'CTO is the installed agent acme-co-cto.' })
    // Nothing is written: the stored settings are untouched and the built-in list is not mutated.
    expect(db.prepare('SELECT COUNT(*) AS n FROM settings').get()).toEqual({ n: 0 })
    expect(BUILT_IN_BOTS.find(b => b.name === 'CTO')!.agent_slugs).toEqual(['your-org-cto'])
  })

  it('with no database (the bare built-in list) nothing is resolved', () => {
    expect(listBots()).toEqual(BUILT_IN_BOTS)
  })

  it('settings.bot_agent_slugs is the override: it wins over an automatic match', () => {
    const db = settingsDb({ bot_agent_slugs: JSON.stringify({ CTO: ['lead-dev'] }) })
    const installed = ['acme-co-cto', 'lead-dev']
    const bots = listBots(db, { installed })
    const cto = bots.find(b => b.name === 'CTO')!
    expect(cto.agent_slugs).toContain('lead-dev')
    expect(cto.agent_slugs).not.toContain('acme-co-cto')
    expect(botForAgentSlug('acme-co-cto', db)).toBeNull()
    expect(role(builtInRoleStatus(db, { installed }), 'CTO')).toMatchObject({ state: 'configured', slugs: ['lead-dev'] })
  })

  it('an override that names an agent not installed here says so and still picks nothing else', () => {
    const db = settingsDb({ bot_agent_slugs: JSON.stringify({ CTO: ['gone-dev'] }) })
    const r = role(builtInRoleStatus(db, { installed: ['acme-co-cto'] }), 'CTO')
    expect(r).toMatchObject({ state: 'configured', slugs: [] })
    expect(r.detail).toContain('none of the agents it names is installed here')
  })

  it('no matching agent: the role stays unresolved and says so plainly', () => {
    const db = settingsDb()
    const installed = ['writer', 'ctor', 'cto-helper']
    expect(listBots(db, { installed })).toEqual(BUILT_IN_BOTS)
    const r = role(builtInRoleStatus(db, { installed }), 'CTO')
    expect(r).toMatchObject({ state: 'unresolved', slugs: [] })
    expect(r.detail).toBe('No agent is installed for CTO. Install one whose slug ends in -cto, or name it in settings.bot_agent_slugs.')
  })

  it('two agents could be the role: none is picked', () => {
    const db = settingsDb()
    const installed = ['acme-co-cto', 'beta-inc-cto']
    expect(listBots(db, { installed }).find(b => b.name === 'CTO')!.agent_slugs).toEqual(['your-org-cto'])
    const r = role(builtInRoleStatus(db, { installed }), 'CTO')
    expect(r.state).toBe('unresolved')
    expect(r.detail).toContain('More than one installed agent could be CTO (acme-co-cto, beta-inc-cto), so none was picked')
  })

  it('a slug another bot already answers to is never taken, and the longest role wins', () => {
    const db = settingsDb({ bot_agent_slugs: JSON.stringify({ CFO: ['acme-co-cto'] }) })
    // acme-co-cto was given to CFO by the operator: CTO does not claim it.
    const { bots, roles } = resolveInstalledRoles(listConfiguredBots(db), ['acme-co-cto'], { CFO: ['acme-co-cto'] })
    expect(bots.find(b => b.name === 'CTO')!.agent_slugs).toEqual(['your-org-cto'])
    expect(roles.find(r => r.name === 'CTO')!.state).toBe('unresolved')
    // The shipped placeholder files themselves are "installed", not matched to another role.
    const shipped = resolveInstalledRoles(BUILT_IN_BOTS, ['your-org-cto']).roles.find(r => r.name === 'CTO')!
    expect(shipped).toMatchObject({ state: 'installed', slugs: ['your-org-cto'] })
  })

  it('the off switch leaves the registry exactly as configured', () => {
    const db = settingsDb({ bot_registry_auto_roles: '0' })
    const installed = ['acme-co-cto']
    expect(listBots(db, { installed })).toEqual(BUILT_IN_BOTS)
    expect(role(builtInRoleStatus(db, { installed }), 'CTO').state).toBe('unresolved')
  })

  it('per workspace: a role whose agent may not work there is unresolved there, and nothing is granted', () => {
    const db = settingsDb()
    const installed = ['acme-co-cto']
    const mayWork = (slug: string, ws: string) => slug === 'acme-co-cto' && ws === 'ops'
    expect(role(builtInRoleStatus(db, { installed, workspace: 'ops', mayWork }), 'CTO')).toMatchObject({ state: 'resolved', slugs: ['acme-co-cto'] })
    const other = role(builtInRoleStatus(db, { installed, workspace: 'sales', mayWork }), 'CTO')
    expect(other).toMatchObject({ state: 'unresolved', slugs: [] })
    expect(other.detail).toBe('CTO has no agent that may work in the sales workspace (acme-co-cto is not granted it).')
  })
})
