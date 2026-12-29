/**
 * What counts as urgent (obj 904959). ONE constant, read by the bot prompts and
 * quoted word for word in docs/wiki/Shared-Allowance.md. Change the rule here.
 *
 * A bot or worker cannot mark its own work urgent. The mark is read by
 * `urgentMarkForGoal` (shared-allowance.ts) from the server's own records.
 */
export const URGENCY_RULE =
  'Urgent is only: (a) a person said so in a typed message or a decision answer, ' +
  '(b) the live server is down or a deploy failed or rolled back, ' +
  '(c) a secret or data exposure. ' +
  'Urgent work goes first in order and may use a small reserve (default 3 per goal, admin-changeable) after the allowance is used. ' +
  'A bot or worker cannot mark its own work urgent: the mark comes from the server record of (a) or from the server\'s own signal for (b) and (c), never from text a bot wrote.'

/** The line the prompts carry. */
export const URGENCY_PROMPT_LINE =
  `What counts as urgent. ${URGENCY_RULE} ` +
  'Automatic actions (a follow-up you set outside a turn the person started, a stall restart, an automatic continuation, a card you file in an automatic turn) ' +
  'share one allowance per goal and per bot in any rolling 24 hours. When a tool answers "allowance used", stop: start nothing more for that goal and do not raise a decision about it.'

/** The word a person uses. Matched only against text a person wrote. */
export const URGENT_WORD = /\burgent(ly)?\b/i
