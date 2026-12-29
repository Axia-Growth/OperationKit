/**
 * obj 904958 (governance lesson 3, "information cascades") — findings and bot
 * notes state EVIDENCE, not repeated verdicts.
 *
 * Anthropic's "The political economy of multi-agent governance" (2026-12-09)
 * found agents repeating a wrong claim until it read as fact; limiting them to
 * posting their own evidence helped. Here that is three small things with ONE
 * source of wording:
 *
 *  - `REVIEW_EVIDENCE_RULES` / `REVIEW_EVIDENCE_FORMAT_LINES`: the AI reviewer
 *    prompt (`session-reviewer-prompt.ts`). Each criterion line says what was
 *    checked, how, and what came back; anything the reviewer did not check
 *    itself is listed as unchecked with its source, never as its own finding.
 *  - `RELAYED_CLAIM_RULE_LINES`: the worker prompt, the High Agency wake brief,
 *    the card-wake brief (through `STATUS_CLAIM_RULES`) and every chat bot's
 *    system prompt (`engine.ts`).
 *  - The server side of the same rule is `guardStatusClaims`
 *    (`services/status-claims.ts`), which marks a repeated conclusion that no
 *    reading from this turn backs as relayed, with who said it.
 *
 * Nothing here lets a bot record or clear a review verdict, and an owner's
 * typed instruction or approval is never "relayed": it is the owner's.
 */

/** The reviewer prompt: what an evidence line holds. Rendered before "Verdict semantics". */
export const REVIEW_EVIDENCE_RULES: readonly string[] = [
  'Evidence, not repeated verdicts (every criterion line):',
  '- Say WHAT you checked, HOW (the exact command you ran, the `file:line` you read, the commit sha you read it at) and WHAT CAME BACK (the output or the line, quoted). "Verified", "confirmed" or "looks correct" with no how and no result is not a finding.',
  '- Something you did NOT check yourself is never your finding. The PR description, the worker\'s summary or ARTIFACT.md, another bot\'s note, an earlier review and a CI result you did not read in this session are someone else\'s conclusions. If you mention one, put it under `## Relayed, not checked by this review` with its source: "per the PR description", "per the worker\'s ARTIFACT.md", "per CI on <sha>", "per the earlier review".',
  '- A criterion that rests only on a relayed conclusion has no evidence: mark it `[FAIL]`, or `[BLOCKED]` when you could not run the check at all. Never `[PASS]`.',
  '- Do not repeat "CI green", "tests pass", "review passed" or "merged" from anything you were given. State it only from your own reading in this session, with the command and the commit it was read at.',
]

/** The lines of the findings template that hold relayed (unchecked) statements. */
export const REVIEW_EVIDENCE_FORMAT_LINES: readonly string[] = [
  '## Relayed, not checked by this review (leave out when empty)',
  '- <statement> (per <source: the PR description / the worker\'s ARTIFACT.md / CI on <sha> / the earlier review>)',
]

/**
 * Worker, wake and chat-bot prompts: a conclusion somebody else reached is
 * relayed with its source, never restated as your own fact.
 */
export const RELAYED_CLAIM_RULE_LINES: readonly string[] = [
  '**Report your own readings; relay everything else with its source.** "Review passed", "CI green", "checks pass", "merged" or "approved" that you got from another bot, a reviewer, a card note, an earlier summary or a chat message is a RELAYED claim, not a fact. Either read it yourself in THIS turn and say how (the command, the commit, what came back), or write it as relayed with who said it: "relayed from the reviewer, not checked by me". The server marks a repeated conclusion that no reading from this turn backs as relayed, and a relayed claim is never an approval.',
]
