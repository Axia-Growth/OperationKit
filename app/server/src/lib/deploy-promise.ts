/**
 * obj 902838 — a bot turn must never promise a deploy it cannot start.
 *
 * Decision #484 (2026-12-10): an Operation Kit Dev WAKE told the owner it would
 * deploy "on its next wake". Wakes have no deploy tool (`devOpsGate` refuses
 * `wake_turn`), so the promise could never be kept and nothing ran for two
 * hours. Two rules now:
 *  1. the wake brief says so (`DEPLOY_PROMISE_RULE`, in `cardWakeRules`);
 *  2. the server checks every final chat / wake answer: when the turn had no
 *     tool that can start a deploy and the answer promises one, a plain note is
 *     appended (`annotateDeployPromise`, called in `runModelLoop`). The person
 *     then reads the truth next to the promise.
 *
 * The way a deploy really starts without a typed chat message is a decision:
 * when the owner answers "Deploy now", the server queues it
 * (services/decision-deploy.ts). Pure functions, no I/O.
 */

/** Chat tools that can start a deploy in this turn. */
export const DEPLOY_START_TOOLS: readonly string[] = ['dev_deploy', 'deploy_on_owner_word']

const SUBJECT = String.raw`(?:\bI['’]ll|\bI\s+will|\bI['’]m\s+going\s+to|\bI\s+am\s+going\s+to|\bwe['’]ll|\bwe\s+will|\bDev\s+will|\bOperation\s+Kit\s+Dev\s+will)`
const FILLER = String.raw`(?:\s+(?:then|now|also|immediately|right\s+away|go\s+ahead\s+and|kick\s+off|run|start|trigger|do)(?:\s+the)?)*`
const PATTERNS: RegExp[] = [
  // "I'll deploy", "Dev will then run the deploy", "we'll kick off the deploy"
  new RegExp(String.raw`${SUBJECT}${FILLER}\s+(?:re-?)?deploy(?:s|ment)?\b`, 'i'),
  // "deploy on my next wake", "deploys at the next wake"
  /\b(?:re-?)?deploy\w*\b[^.\n]{0,60}?\b(?:on|at|in|during)\s+(?:my|the|its|our)\s+next\s+(?:wake|turn|run|check-?in)\b/i,
  // "I've queued the deploy", "I have started a deploy"
  /\bI(?:['’]ve|\s+have)\s+(?:queued|started|kicked\s+off|triggered|scheduled)\s+(?:a\s+|the\s+)?(?:re-?)?deploy/i,
]

/** True when the text promises (or claims) a deploy the speaker would run. */
export function promisesDeploy(text: string | null | undefined): boolean {
  const t = String(text ?? '')
  return PATTERNS.some(re => re.test(t))
}

export const DEPLOY_PROMISE_NOTE =
  'Platform note: this turn has no deploy tool, so nothing was deployed and nothing is queued. ' +
  'A deploy starts only when the owner answers a "Deploy now" decision (the server then queues it) ' +
  "or types deploy in Operation Kit Dev's chat."

/** The wake-brief rule line (no leading dash). */
export const DEPLOY_PROMISE_RULE =
  'You cannot start a deploy in a wake, and a later wake cannot either. Never say you will deploy (now, later, or "on my next wake"). ' +
  'If a deploy is needed, raise a decision with a "Deploy now" option: when the owner picks it, the server queues the deploy itself and posts the result back.'

/**
 * The answer as stored: unchanged when the turn could start a deploy or the
 * text promises none; otherwise the note is appended once.
 */
export function annotateDeployPromise(text: string, toolNames: readonly string[]): { text: string; flagged: boolean } {
  if (toolNames.some(n => DEPLOY_START_TOOLS.includes(n))) return { text, flagged: false }
  if (!promisesDeploy(text) || text.includes(DEPLOY_PROMISE_NOTE)) return { text, flagged: false }
  return { text: `${text}\n\n${DEPLOY_PROMISE_NOTE}`, flagged: true }
}
