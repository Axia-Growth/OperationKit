import { describe, expect, it } from 'vitest'
import { AUTOMATION_KINDS, SERVER_INTERNAL_KINDS, isServerInternal, splitAutomations, type AutomationKind } from './automations'

/* obj 904937: the Automations page opens on what a person or a bot set up;
   the server's own jobs sit under Advanced. The rule reads `kind` only. */
describe('isServerInternal: the classification rule', () => {
  it.each<[AutomationKind, boolean, string]>([
    ['scheduled-task', false, 'an AI task / routine / High Agency wake (routines table)'],
    ['script-task', false, 'a script on a schedule (routines table)'],
    ['workflow', false, 'a workflow (flow_definitions)'],
    ['host-cron', true, 'a file in /etc/cron.d'],
    ['systemd-timer', true, 'a systemd timer on the host'],
    ['background-service', true, 'an in-process loop, e.g. the every-2-s workflow engine or the CPU sampler'],
  ])('%s -> internal=%s (%s)', (kind, internal) => {
    expect(isServerInternal({ kind })).toBe(internal)
  })

  it('every kind is classified, and the internal kinds are real kinds', () => {
    for (const k of SERVER_INTERNAL_KINDS) expect(AUTOMATION_KINDS).toContain(k)
    const internal = AUTOMATION_KINDS.filter(kind => isServerInternal({ kind }))
    const scheduled = AUTOMATION_KINDS.filter(kind => !isServerInternal({ kind }))
    expect(internal).toEqual(['host-cron', 'systemd-timer', 'background-service'])
    expect(scheduled).toEqual(['scheduled-task', 'script-task', 'workflow'])
  })

  it('never reads the name: a task called like a server job stays a scheduled task', () => {
    expect(isServerInternal({ kind: 'scheduled-task', name: 'CPU sampler sweep (every 2 s)' } as { kind: AutomationKind })).toBe(false)
    expect(isServerInternal({ kind: 'background-service', name: 'Weekly client report' } as { kind: AutomationKind })).toBe(true)
  })
})

describe('splitAutomations', () => {
  const items = [
    { id: 'routine:1', kind: 'scheduled-task' },
    { id: 'service:flow-engine', kind: 'background-service' },
    { id: 'flow:12', kind: 'workflow' },
    { id: 'host-cron:backup', kind: 'host-cron' },
    { id: 'routine:2', kind: 'script-task' },
    { id: 'systemd:b2-backup', kind: 'systemd-timer' },
  ] as const

  it('puts every item in exactly one view, keeping order', () => {
    const { scheduled, internal } = splitAutomations(items)
    expect(scheduled.map(a => a.id)).toEqual(['routine:1', 'flow:12', 'routine:2'])
    expect(internal.map(a => a.id)).toEqual(['service:flow-engine', 'host-cron:backup', 'systemd:b2-backup'])
    expect([...scheduled, ...internal].map(a => a.id).sort()).toEqual(items.map(a => a.id).sort())
    expect(scheduled.some(isServerInternal)).toBe(false)
    expect(internal.every(isServerInternal)).toBe(true)
  })

  it('an empty list splits into two empty views', () => {
    expect(splitAutomations([])).toEqual({ scheduled: [], internal: [] })
  })
})
