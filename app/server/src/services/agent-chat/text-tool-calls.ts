/**
 * A bot action written as text is never silently dropped (obj 902839).
 *
 * The CLI providers (Claude, Gemini) speak tools through a text protocol: the
 * model wraps calls in `<tool_calls>[...]</tool_calls>`. Sometimes it writes one
 * the parser cannot take (bad JSON, a name not offered in that model call, or
 * no tools offered at all), and since obj 902787 that envelope is hidden from
 * the person. Hiding it was right; losing the ACTION was not: on 2026-12-10
 * Operation Kit Dev "started" a live-voice loop and raised two decisions as
 * text, and none of them happened.
 *
 * The chat engine (`runModelLoop`) now, when a round ends with such an envelope:
 *   1. runs the calls it can read that name a tool OFFERED this round, once,
 *      through the same tool path a real call takes (`runChatTool` / MCP, every
 *      gate unchanged);
 *   2. otherwise asks the model ONCE to make the call properly (a retry);
 *   3. if that also fails, posts a plain-language note in the chat (and on the
 *      loop the action was about, when there is one) naming what did not run.
 * The raw envelope text is never shown. A native-tool provider (OpenAI-style,
 * Anthropic API) that puts the envelope in its text content gets the same.
 */
import { clip } from '../../../../shared/text.js'
import { newToolCallId, readTextToolCalls, splitToolEnvelope, type OAIToolCall, type TextToolCall } from '../llm-gateway/translate.js'

export interface TextToolCalls {
  /** The prose before the envelope: the only part that may be shown. */
  prose: string
  /** Every call the model wrote as text that could be read, any name. */
  written: TextToolCall[]
  /** The written calls that name a tool offered this round, as real calls. */
  runnable: OAIToolCall[]
}

/** The tool calls a model reply wrote as text, or null when it wrote none. */
export function textToolCallsIn(out: { content: string | null; droppedToolText?: string }, offered: ReadonlySet<string>): TextToolCalls | null {
  let prose: string
  let body: string
  if (out.droppedToolText !== undefined) {
    prose = (out.content ?? '').trim()
    body = out.droppedToolText
  } else {
    const split = out.content ? splitToolEnvelope(out.content) : null
    if (!split) return null
    prose = split.prose
    body = split.body
  }
  const written = readTextToolCalls(body)
  const runnable: OAIToolCall[] = written
    .filter(c => offered.has(c.name))
    .map(c => ({ id: newToolCallId(), type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } }))
  return { prose, written, runnable }
}

const ACTION_WORDS: Record<string, string> = {
  start_loop: 'start a loop',
  post_loop_update: 'post a loop update',
  link_loop_cards: 'link cards to a loop',
  complete_loop: 'mark a loop complete',
  raise_decision: 'ask you a decision',
  create_objective: 'file a card',
  propose_outcome: 'propose a breakdown',
  repo_session_start: 'start a repo session',
  message_bot: 'message another bot',
  schedule_followup: 'schedule a check-back',
}

/** "start a loop ("Live, two-way voice chat with agents")" — plain words, never JSON. */
export function describeTextAction(c: TextToolCall): string {
  const words = ACTION_WORDS[c.name] ?? `run ${c.name}`
  const what = [c.arguments.title, c.arguments.question, c.arguments.body, c.arguments.note].find(v => typeof v === 'string' && v.trim()) as string | undefined
  return what ? `${words} ("${clip(what, 120, { collapseWhitespace: true, suffix: '…' })}")` : words
}

/** The one retry: what the model wrote as text did not run; call it properly or say why not. */
export function textToolRetryPrompt(written: TextToolCall[], offered: ReadonlySet<string>): string {
  const named = written.map(c => c.name)
  const missing = named.filter(n => !offered.has(n))
  const what = written.length ? `It named: ${[...new Set(named)].join(', ')}.` : 'It could not be read as JSON.'
  const notHere = missing.length ? ` These are not tools you have in this step: ${[...new Set(missing)].join(', ')}.` : ''
  return [
    '[platform check] Your last reply wrote a tool call as TEXT inside <tool_calls>, so NOTHING ran and the person did not see it.',
    `${what}${notHere}`,
    'If you still mean to do it, make the call now through the tool interface with complete JSON arguments, using only tools you have. If you cannot, say so in one plain sentence. Never write tool calls as text.',
  ].join(' ')
}

/** The plain-language note when an action written as text still did not run. */
export function textToolNotRunNote(botName: string, written: TextToolCall[]): string {
  const actions = written.length ? written.map(describeTextAction) : ['do something']
  const list = actions.length === 1 ? actions[0] : `${actions.slice(0, -1).join(', ')} and ${actions[actions.length - 1]}`
  return `${botName} tried to ${list}, but wrote it as text instead of running it, so it did not happen. Ask again (or say "try again") and it will be retried.`
}

/** The loop a dropped action was about: the first `loop_id` it named, else the wake's loop. */
export function loopOfTextActions(written: TextToolCall[], wakeLoopId?: number | null): number | null {
  for (const c of written) {
    const raw = c.arguments.loop_id
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.replace(/^L-?/i, '')) : NaN
    if (Number.isSafeInteger(n) && n > 0) return n
  }
  return wakeLoopId != null && wakeLoopId > 0 ? wakeLoopId : null
}
