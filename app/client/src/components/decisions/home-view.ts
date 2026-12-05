import { LOOP_CARD_GROUPS, type DecisionView } from '@operationkit/shared'
import type { LoopFeedItem } from '../loops/loops-api'

/* Pure view rules for the Needs you home (obj 902311, Calm redesign 3/9,
   Figma "Home / Needs you" 35:2). No React, so the tests read them directly.

     Good morning, Operator
     3 decisions need you. 2 loops are ready to close. 4 are running.
     Decisions      — each tied to its loop: question, one-line what, bot · loop · when
     Ready to close — loops their bot marked complete (violet Ready for review)
     Running        — loops at work, with the goal line and the last action
     To General · it hands your request to the right bot              */

/** The person's display name: "operator" → "Operator". */
export function displayName(username: string): string {
  return username ? username[0].toUpperCase() + username.slice(1) : username
}

/** "Good morning" before noon, "Good afternoon" before six, then "Good evening". */
export function greeting(now: Date = new Date()): string {
  const h = now.getHours()
  if (h < 12) return 'Good morning'
  if (h < 18) return 'Good afternoon'
  return 'Good evening'
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

/**
 * The line under the greeting. Loop counts only when loops are on (the
 * server's loops_enabled switch); with loops off the line is about decisions.
 */
export function summaryLine({ decisions, ready, running, loopsOn }: { decisions: number; ready: number; running: number; loopsOn: boolean }): string {
  const parts = [
    decisions === 0
      ? 'No decisions need you.'
      : `${decisions} ${plural(decisions, 'decision needs', 'decisions need')} you.`,
  ]
  if (loopsOn) {
    parts.push(ready === 0 ? 'No loops are ready to close.' : `${ready} ${plural(ready, 'loop is', 'loops are')} ready to close.`)
    parts.push(running === 0 ? 'None are running.' : `${running} ${plural(running, 'is', 'are')} running.`)
  }
  return parts.join(' ')
}

/** The first sentence of a text, at most `max` characters (an ellipsis when cut). */
export function firstSentence(text: string | null | undefined, max = 140): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim()
  if (!t) return ''
  const m = t.match(/^.*?[.!?](?=\s|$)/)
  const s = m ? m[0] : t
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s
}

/** Text on one line, at most `max` characters (an ellipsis when cut). */
export function oneLine(text: string | null | undefined, max = 160): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

/** The one-line "what" under a decision's question: where things stand (the row truncates it). */
export function decisionWhat(d: Pick<DecisionView, 'briefing' | 'raw_note'>): string {
  return oneLine(d.briefing.context) || oneLine(d.raw_note)
}

/** Total cards linked to a loop (the server's total; the groups summed when an older server omits it). */
export function loopCardTotal(l: Pick<LoopFeedItem, 'card_counts'>): number {
  const c = l.card_counts
  return typeof c.total === 'number' ? c.total : LOOP_CARD_GROUPS.reduce((n, g) => n + (c[g] ?? 0), 0)
}

export function cardsText(n: number): string {
  return `${n} ${plural(n, 'card', 'cards')}`
}

/** "last: opened PR #998" from the loop's latest update (one line). */
export function lastActionText(l: Pick<LoopFeedItem, 'latest_update'>, max = 60): string | null {
  const body = firstSentence(l.latest_update?.body, max)
  return body ? `last: ${body.replace(/[.]$/, '')}` : null
}

/**
 * The chat bot the home box talks to: General, the bot that hands a
 * request to the right bot. Matched by its slug or its name; null when this
 * install has none (the box then points at the Bots page instead).
 */
export const ROUTER_BOT_SLUG = 'general'
export const ROUTER_BOT_NAME = 'General'

export function pickRouterBot<T extends { slug: string; name: string }>(agents: readonly T[]): T | null {
  // Compare against the two constants (never a lowercased copy of the name), so a
  // rename of the router bot changes the code and its tests the same way.
  const name = ROUTER_BOT_NAME.toLowerCase()
  return (
    agents.find(a => a.slug === ROUTER_BOT_SLUG)
    ?? agents.find(a => a.name.trim().toLowerCase() === name)
    ?? null
  )
}
