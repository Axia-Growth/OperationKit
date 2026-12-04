/**
 * Settings → Models: plain-language help for the two questions people ask on
 * this page (obj 902148): "how is a model picked for a card?" and "what does a
 * seat's Priority number do?".
 *
 * Copy only — no behaviour. Every sentence mirrors existing server code:
 * - model choice: resolveObjectiveModel / getGruntModelId / getPlannerModelId /
 *   getReviewerModelId (server/src/services/model-registry.ts) and
 *   cardModelForBot (server/src/services/agent-chat/bot-card-model.ts);
 * - seat choice: pickSeat / resolveEngineFailover (server/src/services/seat-pool.ts)
 *   and pickOptions in account-router.ts (sandboxed sessions spread).
 * If that code changes, change this text with it.
 */
import type { ReactNode } from 'react'

export interface HelpTopic {
  id: string
  title: string
  points: string[]
}

export const MODEL_CHOICE_HELP: HelpTopic = {
  id: 'models-help-choice',
  title: 'How a model is picked for a card',
  points: [
    'A model picked on the card always wins, as long as that model is switched on below. A bot’s own model goes onto the cards it files only when that model is switched on here; otherwise the card gets the usual choice.',
    'No model picked: everyday task and bug cards that do not open a pull request (and do not hand work out to other cards) run on the cheaper everyday model, Sonnet 5 when it is switched on, otherwise the Default model.',
    'Projects, cards that open a pull request, and cards that hand work out to other cards run on the Default model set below.',
    'The Planner model is used only for the planning step. With no Planner set, planning uses the Default model.',
    'The AI reviewer runs on the cheaper everyday model. With "Reviewer model" switched on (bottom of this page), it uses another switched-on Claude model, the Default first, but only when the reviewer would otherwise be the same model that did the work.',
    'Only switched-on models can be picked. New models pulled from a provider start switched off. Making a model the Default or Planner switches it on, and those two cannot be switched off until the role moves to another model.',
    'Gemini 4 Neon shows up in pickers only after a Google AI seat is signed in above. It cannot be the Default or the Planner: pick it on a card or a bot. If the Google seat is signed out or unavailable, a Neon card waits; it never quietly moves to Claude.',
    'A running card whose model is later switched off is not moved to another model. You get an alert instead.',
  ],
}

export const PRIORITY_HELP: HelpTopic = {
  id: 'models-help-priority',
  title: 'What seat Priority means',
  points: [
    'Priority is the number on each subscription seat (Claude, Codex, Grok, Google AI). It sets the order seats are tried in. It is not a rating of the model.',
    'Lower numbers are tried first. Each new session uses a healthy, signed-in seat of the provider the card is already on, starting with the lowest number.',
    'When two seats share a number, the one with fewer sessions running now goes first, then the one with fewer sessions today, then the one that used less today.',
    'When cards run in their own sandbox, a seat with nothing running is picked before a busy one, even if its number is higher.',
    'A seat that hits a usage limit, answers empty, or needs a reconnect rests, and the next healthy seat of the same provider takes over (see "When an account is limited").',
    '"Engine failover" further down is separate, off unless you turn it on, and set per workspace. It acts only when every seat of the card’s provider is unavailable: then it tries the other providers in the order listed. Cards pinned to one provider never move.',
    'Google AI is never a failover target, and a Gemini 4 Neon card never leaves Google AI; it waits instead. After a failover, that session runs on the first switched-on model of the new provider; the card itself keeps its model.',
  ],
}

export const MODELS_HELP_TOPICS: HelpTopic[] = [MODEL_CHOICE_HELP, PRIORITY_HELP]

/** Short visible hint next to each seat's Priority box. */
export const PRIORITY_FIELD_HINT = 'Lower numbers are tried first. Not a model rating.'

function HelpDetails({ topic, children }: { topic: HelpTopic; children?: ReactNode }) {
  return (
    <details id={topic.id} className="group rounded-md border border-line-soft bg-surface-0 px-3 py-2">
      <summary className="cursor-pointer select-none rounded py-1.5 text-sm font-medium text-fg-1 outline-none focus-visible:ring-2 focus-visible:ring-accent/40">
        {topic.title}
      </summary>
      <ul className="mt-2 list-disc space-y-1.5 pb-1 pl-5 text-sm text-fg-2">
        {topic.points.map(p => <li key={p}>{p}</li>)}
      </ul>
      {children}
    </details>
  )
}

/** The two explainers, collapsed by default, at the top of Settings → Models. */
export function ModelsHelp() {
  return (
    <div className="space-y-2" data-testid="models-help">
      {MODELS_HELP_TOPICS.map(t => <HelpDetails key={t.id} topic={t} />)}
    </div>
  )
}
