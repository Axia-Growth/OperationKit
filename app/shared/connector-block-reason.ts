/**
 * Why a card has no connected account, in plain words (obj 902855, L-27 B5 part 4).
 *
 * Two causes used to read as jargon on the card ("bot_scope", "delegated_card"):
 *  - the agent that WORKS the card is one of the built-in agents with a FIXED list
 *    of connected accounts (the server's agent packs), and this account is not on
 *    that list. Since obj 902860 the list is the working agent's own, whoever
 *    owns the card (when the working agent has no list, the owning agent's);
 *  - someone else assigned the card to its owner, and the owner has not allowed
 *    their account on work assigned by others ("allow_delegated" is off).
 * ONE place for the words, so the card line, the worker's note, the decision
 * panel and the broker's refusal all say the same thing. Text only: it decides
 * nothing and reads nothing.
 */
export type ConnectorBlockCause = 'bot_scope' | 'delegated_card'

export interface ConnectorBlockReason {
  /** Why the card is blocked, one sentence, no trailing period. */
  why: string
  /** Who fixes it and where, one sentence, with its period. */
  fix: string
}

export function connectorBlockReason(cause: ConnectorBlockCause, account: string): ConnectorBlockReason {
  if (cause === 'bot_scope') {
    return {
      why: `the agent that works this card has a fixed list of connected accounts it may use, and ${account} is not on that list`,
      fix: `The list is the working agent's own, whichever agent owns the card. The owner's "Who can use it" rule cannot add it, even when it says All agents. Only an admin can change the agent's list, so give the card to an agent that has ${account}, or ask an admin.`,
    }
  }
  return {
    why: `someone else assigned this card to its owner, and the owner has not allowed their ${account} on work assigned by others`,
    fix: `The owner switches on "Work assigned by others" in Settings, Connectors, ${account}, Who can use it.`,
  }
}

/** Both halves as one line, for a card note or a refusal. */
export function connectorBlockLine(cause: ConnectorBlockCause, account: string): string {
  const r = connectorBlockReason(cause, account)
  return `${r.why}. ${r.fix}`
}
