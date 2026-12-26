/**
 * Do not ask the person for access that already exists (obj 904834, decision #2164 option A).
 *
 * In the 30 days to 2026-12-20 the owner got 33 asks on his own login for a
 * GitHub or access grant that was already there, and took the recommendation
 * every time; his only notes said the ask was not needed ("you already have
 * these secrets", "GitHub is on for all agents").
 *
 * This file is the ONE source of the rule's words. It is rendered by:
 *  - the chat system prompt (`systemPromptFor` in agent-chat/engine.ts), which
 *    serves chat turns, card wakes and bot-to-bot wakes;
 *  - `stopForOwnerRules` (services/decision-prompt.ts), which is in the card
 *    worker's brief and in the High Agency wake brief.
 * The server backs it for the narrow case it can see itself: `planRaise`
 * (services/decision-raise-policy.ts) does not put a card's "missing GitHub /
 * missing secret NAME" ask in front of the person when that exact grant exists.
 *
 * The rule changes no access: it only says when NOT to ask. Anything that
 * widens access is still the person's decision.
 */
export const EXISTING_GRANT_RULE_LINES: readonly string[] = [
  '**Do not ask for access that already exists (decision #2164).** Before you ask the person for GitHub access, a connector, a grant, a switch or a secret, check the live state first with the tools you have (for example secrets_list, full_access_status, the secret names listed in your prompt, the card\'s GitHub pre-start check, connector status) and check this workspace\'s saved answers.',
  '- If it already exists: do not ask. Carry on, and post one line saying what you found.',
  '- If it is really missing: ask once for the whole workspace, not once per card. First look for an open decision about the same grant and add to it instead of raising a new one.',
  '- Anything that WIDENS access still goes to the person as a decision: a new repo, a new mailbox, a new secret, a new connector, a new workspace, or a wider scope than was given. You never grant yourself anything.',
]

export const EXISTING_GRANT_RULE_TEXT = EXISTING_GRANT_RULE_LINES.join('\n')
