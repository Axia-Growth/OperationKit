/**
 * Hard stops for a command typed into a session from Running work (obj 901868).
 *
 * The owner may command any of their own sessions in one workspace without an
 * extra "are you sure" step. That does NOT make the sessions list a new door to
 * the actions Full Auto never takes (FULL_AUTO_HARD_STOPS, services/full-auto.ts):
 * a command that asks a session to move money or enter payment details, revoke /
 * mint / replace a credential or widen a scope, change Cloudflare DNS or Access,
 * deploy, merge a production-issue fix, or merge the reserved PR is refused here.
 * Each of those keeps the approval path it already has (a decision on the card,
 * a delegation grant, Deploy on your word in the bot chat, a person on GitHub).
 *
 * Deliberately simple and on the cautious side: a verb near an object, matched
 * in either order inside one sentence. A false refusal costs one click (open the
 * card or chat and type it there); a false allow would be a new bypass.
 *
 * Pure: no imports from the database, so it is cheap to test.
 */
import type { SessionCommandHardStop } from '@operationkit/shared'
import { isProductionIssueCard } from './production-issue.js'

export interface HardStopHit {
  key: SessionCommandHardStop
  label: string
}

const LABELS: Record<SessionCommandHardStop, string> = {
  money: 'move money or enter bank or payment details',
  credentials: 'revoke, replace or mint a credential, or widen a scope',
  dns_access: 'change Cloudflare DNS or Access',
  deploy: 'deploy',
  production_issue: 'merge or deploy a production-issue fix',
  reserved_pr: 'merge the reserved pull request (PR 645)',
}

/** verb … object or object … verb, within one sentence (no `.`, `!`, `?` or newline between). */
function near(text: string, verbs: string, objects: string): boolean {
  const gap = '[^.!?\\n]{0,60}?'
  // Objects may start with a symbol ($, €, £), so their edge is "no letter or digit next to it", not a word boundary.
  const obj = `(?<![a-z0-9])(?:${objects})(?![a-z])`
  return new RegExp(`\\b(?:${verbs})\\b${gap}${obj}`, 'i').test(text) || new RegExp(`${obj}${gap}\\b(?:${verbs})\\b`, 'i').test(text)
}

// Money: a payment verb with any money object, or a generic verb (send, move)
// only with an amount or "money"/"funds", so "move the payment button" is not one.
const PAY_VERBS = 'pay|pays|paying|paid|transfer|wire|refund|charge|withdraw|deposit|payout|pay out|purchase|buy|top up'
const PAY_OBJECTS = 'money|funds|\\$\\s?\\d|\\d+\\s?(?:usd|eur|gbp|dollars|euros|pounds)\\b|€|£|invoices?|bills?|payments?|payouts?|bank|stripe|paypal|credit card|card on file|vendor|supplier|contractor'
const MOVE_VERBS = 'send|move|fund|wire'
const MOVE_OBJECTS = 'money|funds|\\$\\s?\\d|\\d+\\s?(?:usd|eur|gbp|dollars|euros|pounds)\\b|€|£'
const PAYMENT_DETAIL_VERBS = 'submit|enter|add|update|change|paste|fill|save|store|replace|give'
const PAYMENT_DETAILS = 'bank details|bank account|account number|routing number|iban|swift|sort code|card number|credit card number|cvv|cvc|payment details|payment method|billing details'

// Credentials: the verbs that end or replace one, on a credential object.
// ("reset password flow" / "create a token counter" are ordinary feature work.)
const CRED_VERBS = 'revoke|rotate|regenerate|mint|reissue|roll|invalidate|replace|re-key|rekey'
const CRED_OBJECTS = 'api[ -]?keys?|tokens?|credentials?|passwords?|secrets?|ssh keys?|deploy keys?|client secrets?|access keys?|personal access tokens?|service accounts?|signing keys?|master key|kek|oauth (?:app|client|grant)s?'
const SCOPE_VERBS = 'widen|expand|broaden|escalate|elevate|grant'
const SCOPE_OBJECTS = 'scopes?|permissions?|privileges?|admin (?:role|rights|access)|full access|owner role|write access'

const DNS_VERBS = 'change|update|add|remove|delete|edit|create|point|set|switch|repoint|move|bypass|allow|disable|enable|modify|open'
const DNS_OBJECTS = 'dns|cloudflare|nameservers?|cname|a record|aaaa record|mx record|txt record|zero trust|access polic(?:y|ies)|access app(?:lication)?s?|cf access'

// Deploy as an instruction ("deploy it", "merge and deploy", "please redeploy"),
// not a noun ("fix the deploy script").
const DEPLOY_NOUNS = 'script|scripts|config|doc|docs|step|steps|pipeline|flow|code|guard|logic|tool|tools|route|button|page|test|tests|status|log|logs|history|lock|panel|card'
const DEPLOY = new RegExp(
  `(?:^|[.!?\\n]\\s*|\\b(?:please|now|then|and|go|can you|could you|you can|to|just)\\s+)(?:re-?)?deploy\\b(?!\\s+(?:${DEPLOY_NOUNS})\\b)` +
    '|\\bself-deploy\\.sh\\b|\\b(?:ship|push)(?: it)? to prod(?:uction)?\\b|\\bgo live\\b|\\brestart the (?:server|backend)\\b',
  'i',
)
const MERGE = /\b(?:merge|merging|squash|ship|release)\b/i
const RESERVED_PR = /\b(?:pr|pull request|#)\s*#?\s*645\b/i

/**
 * The first hard stop this command names, or null. `card` is the target card
 * when the session is a card's (its origin decides the production-issue stop).
 */
export function commandHardStop(text: string, card?: { origin?: string | null } | null): HardStopHit | null {
  const t = String(text ?? '')
  const hit = (key: SessionCommandHardStop): HardStopHit => ({ key, label: LABELS[key] })
  if (near(t, PAY_VERBS, PAY_OBJECTS) || near(t, MOVE_VERBS, MOVE_OBJECTS) || near(t, PAYMENT_DETAIL_VERBS, PAYMENT_DETAILS)) return hit('money')
  if (near(t, CRED_VERBS, CRED_OBJECTS) || near(t, SCOPE_VERBS, SCOPE_OBJECTS)) return hit('credentials')
  if (near(t, DNS_VERBS, DNS_OBJECTS)) return hit('dns_access')
  if (isProductionIssueCard(card) && (DEPLOY.test(t) || MERGE.test(t))) return hit('production_issue')
  if (RESERVED_PR.test(t) && MERGE.test(t)) return hit('reserved_pr')
  if (DEPLOY.test(t)) return hit('deploy')
  return null
}

/** The refusal line the person reads. */
export function hardStopMessage(h: HardStopHit): string {
  return `Not sent: this asks the session to ${h.label}. That is a hard stop, so it is never sent from the sessions list. Use the approval path it already has (a decision on the card, a delegation grant, or the bot chat itself).`
}
