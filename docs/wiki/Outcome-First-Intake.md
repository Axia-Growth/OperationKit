# Outcome-first intake

*obj 901764.* A person says the result they want. A bot proposes how the board will deliver it.
The person edits and approves that proposal in the chat, and the work starts. They never pick
skills, tools or knowledge folders. They own the problem and the definition of done. How the
work gets done is the bot's and the worker's job.

## What the person does

1. In **Bots** (`/chat`), tell a bot that can file cards (the Operator starter, Operation Kit
   Dev, or any bot that lists `create_objective`) what you want, in plain words:
   *"I want a contact form on the website that emails sales, and before-and-after screenshots
   on every PR."*
2. The bot answers with a **Proposed work** panel in the chat:
   - **Your outcome**: your words, kept as written.
   - **The outcome card**: title, brief, **Done when** (one checkable statement) and
     **Acceptance criteria**. An independent reviewer checks the criteria; the worker never
     grades itself.
   - **Parts** (only when the outcome splits into independent pieces): each part is its own
     card with its own done-when and criteria. Parts run in parallel.
   - **Standing rules** for the workspace: rules already saved (tick or untick for these cards)
     and any rule you asked for in this message (tick to save it).
3. Change anything: every line is editable, you can add or remove criteria and parts. The panel
   lists what is missing before you can approve (a card with no done-when or no criterion).
4. Press **Approve and start**. Nothing is filed before that. **Discard** files nothing.

This approval step is for a request that is not yet clear. A clear, specific request skips it:
see "A clear request is filed and started straight away" below.

You can also **Reply** to a waiting panel in words instead of editing it line by line
("drop part 1 and add a criterion about mobile"). Press **Reply** on the panel, type (or
dictate) what to change and press **Send reply**. The agent changes that same panel in place
and it is marked **Revised after your reply** with one line on what changed; no second panel
appears. Edits you made by hand in the fields are kept unless your reply asked to change them.
A reply is never an approval: nothing is filed until you press **Approve and start**. A panel
that was approved or discarded has no Reply.

If an open card already looks like the same work, the panel says which one and the button
becomes **File anyway and start**.

## A clear request is filed and started straight away (obj 904926)

A request does not always need the approval step. The bot picks the path by one rule, and the
server checks it.

**The rule for "clear".** A request is clear and specific when the person's own message names
all three:

1. **What** to build or change.
2. **Where** it lives: the repo, project, page, file or system.
3. What **done** looks like: a result someone can check.

If any one is missing, or the bot would have to guess it, the request is vague.

| Request | Path |
|---|---|
| Clear (all three named) | The bot calls `propose_outcome` with `start_now: true` and `clear_request {what, where, done}`. The cards are filed and started in the same turn. No click. |
| Vague (one is missing) | The bot calls `propose_outcome` without `start_now`. The **Proposed work** panel waits for **Approve and start**, as above. |

After a clear request is filed, the same panel is headed **Work started** and shows the
breakdown as information: your outcome, the title, brief, done when, acceptance criteria, stop
conditions, and the filed cards with their numbers and links. It has two controls:

- **Edit** opens the same fields. **Save changes to the card** writes the new title, brief,
  done when, criteria and stop conditions to the filed cards that are still in planning, queue or
  working. A card that is already running is told its brief changed. Parts cannot be added or
  removed after filing, and standing rules frozen into a card stay as they were.
- **Stop** asks once ("Stop this work? It cancels #N"), then cancels every card of the breakdown
  that is still in planning, queue or working, through the board's own cancel. Cards already in
  review, done or cancelled are left alone and listed.

Both are recorded as the person's action: an `edit` row (actor `user:<name>`, pathway
`outcome-intake-edit-filed`) or the cancel's `status_change` row (actor `user:<name>`, pathway
`outcome-intake-stop`) in `objective_audit`, an activity line, and one line in the chat. The
filing itself is an `agent_action` row with the bot as actor and the three parts of
`clear_request` as the reason.

**The server decides, not the model.** A `start_now` call is filed without a click only when
all of these hold (`fileAndStartCheck`, `services/agent-chat/objective-create-tool.ts`).
Otherwise it becomes an ordinary proposal waiting for approval, and the bot is told why:

- the turn delivers a message the person typed in their signed-in browser (not dictated, not a
  queued message drained later, not an API key, not a follow-up nobody typed);
- `clear_request` gives all three parts, and none is a "not stated" answer;
- no new standing rule rides along (a rule is saved only by the person's own click);
- no open card looks like the same work (the panel then offers **File anyway and start**);
- the switch is on: setting `outcome_file_and_start_enabled` (default on; `0` puts every
  request back on the approval step).

A card wake, a bot-to-bot wake and an outside agent's turn cannot use it at all.

**What it cannot do.** It files and starts cards the bot could already file with
`create_objective`, through the same `createCard` path, and nothing else. It never merges,
deploys, answers a decision, spends money, deletes anything or widens access: those keep
their own approvals. Every card still lands in an open loop. The start is the board's own
Start behind the finite time limit rule every bot-filed card has (`guardAutoStartCeiling`):
with no time limit on the card or the workspace, the card is filed and waits for a person to
press Start, and the chat says so. `time_limit_minutes` and `merge_hold` on the call are passed
to the filed cards exactly as on `create_objective`.

**How it is built.** One server path: `runProposeOutcomeStartNow` stores the proposal and calls
`approveProposal`, the function the Approve click calls, with `mode: 'file_and_start'`. Cards,
parts, the fan-out, loops, frozen standing rules and the approved plan come out the same. Five
additive nullable columns on `outcome_proposals` record it: `start_mode`, `edited_at`,
`edit_count`, `stopped_at`, `stopped_by`. Routes: `PUT /outcome-proposals/:id/filed {proposal}`
and `POST /outcome-proposals/:id/stop`, both for the proposal's own person in a signed-in
browser only. A breakdown the person approved by click has neither control; its cards are
changed on the board as before.

Tests: `app/server/src/routes/agent-chat-file-and-start.test.ts`,
`app/client/src/components/agent-chat/OutcomeProposal.filed.test.tsx`. Evidence:
`tests/smoke/file-and-start-904926/`.

## What happens on approve

The server reuses the board's existing paths instead of a second intake system:

| Step | Existing path |
|---|---|
| File each card | `createCard` in `services/agent-chat/tools.ts`, the same guarded path as the bot's `create_objective`: person ∩ bot workspace, protected-PR text check, possible-duplicate guard, idempotency key, bot ownership and model |
| Record the approved breakdown | `objectives.approved_plan` + `plan_approved_at`, the planning stage's own columns; the worker sees it as "Approved Plan (EXECUTE THIS)" |
| Record the bar | `objectives.acceptance_criteria`, which the worker prompt and the AI reviewer already read |
| Run the parts | the parts are filed under the outcome card and registered with `registerFanout` (`services/fanout.ts`); the poller's fan-out tick starts them under its concurrency ceiling |
| Start | the board's own Start (`runStatusChange` → `working`), so the session cap, duplicate-start guard and every other start gate apply |

A line in the chat then says which cards were filed and whether the outcome card started.

## Standing outcome rules

A standing rule is a per-workspace preference, not a skill file. Examples: "before-and-after
screenshots in the pull request", "link the card in every PR".

- Saved only from a person's own click: the **save** tick on the Proposed work panel at
  approval, or `POST /api/agent-chat/outcome-rules` from a signed-in browser. A bot only
  *suggests* a rule (`standing_rules` on `propose_outcome`).
- `applies_to`: `pr` (default: only cards that open a pull request) or `all`.
- **Every new rule says why (obj 902361).** `why` (one sentence) is required for a NEW rule on
  both app paths: `POST /outcome-rules` answers `400 {code: 'why_required'}` without it, and a
  suggested rule ticked to save on the panel (or in `propose_outcome`) is a gap until it has one.
  `revisit` (a date `YYYY-MM-DD` or a condition) is optional. Saving sets `last_confirmed` to now.
  Rules saved before keep NULL in all three: they still load and apply, and show "No reason
  recorded".
- **The why is shown where the rule is used.** Prompt lines read
  `- <text> — why: <why> (revisit: <revisit>)`; a rule with no why reads `- <text> (no reason
  recorded)`; a revisit date that has come is flagged ("date passed, still applies until a person
  changes it"). The worker block adds: "If a rule's reason clearly does not apply to this card,
  follow the rule anyway and say so in your summary, or raise a decision; never silently skip it."
  The reviewer still grades such a rule, and notes it in its findings. A frozen `rule-<id>`
  criterion carries `(Why: …)` when the rule has one.
- On approval each rule that applies is frozen into the card's acceptance criteria as
  `rule-<id>`, so the reviewer grades it by id. A bot cannot forge a `rule-*` criterion: such
  ids are renumbered.
- Every other card in the workspace gets the rules too: `standingRulesPromptLines`
  (`services/outcome-intake.ts`) adds a "Standing outcome rules" block to the worker prompt
  (`buildPrompt`, after the acceptance criteria) and to the reviewer prompt
  (`buildReviewerPrompt`, after the artifact block). A rule already frozen into the card's
  criteria is not repeated. No rules = both prompts are unchanged.
- Removed by an install admin or the person who saved it (soft delete; cards that froze it keep
  their criterion). At most 20 per workspace.

## For bots

- `propose_outcome` is implied by `create_objective` (like `raise_decision`), so no agent file
  needs an edit. The platform prompt tells every such bot to use it when someone states an
  outcome, and never to ask them to pick skills, tools or folders.
- It is refused in a card wake or a bot-to-bot wake: nobody is there to approve.
- The tool result lists the standing rules already in force, so the bot does not propose them
  again.

## API

All under `/api/agent-chat`, behind sign-in.

| Route | Who |
|---|---|
| `GET /outcome-proposals/:id` | the person the proposal was made for (anyone else: 404) |
| `PUT /outcome-proposals/:id` `{proposal}` | that person, signed-in browser (cookie) only |
| `POST /outcome-proposals/:id/approve` `{proposal?, file_anyway?}` | that person, signed-in browser only; never an API key or a bot |
| `POST /outcome-proposals/:id/discard` | that person, signed-in browser only |
| `GET /outcome-rules?workspace=` | members of the workspace, admins |
| `POST /outcome-rules` `{workspace, text, applies_to, why, revisit?}` | members, signed-in browser only; `why` required for a new rule |
| `DELETE /outcome-rules/:id` | an admin or the rule's author, signed-in browser only |

Tables (`db/schema/outcome-intake.ts`, additive): `outcome_proposals`
(`pending` → `approving` → `approved` | `discarded`; the `approving` claim makes a double click
file nothing twice) and `outcome_rules`. Both are in `SCRUBBED_TABLES`.

The proposal shape and its checks live once in `app/shared/outcome-intake.ts`
(`normalizeProposal`), used by the tool, the routes and the panel.

## What this is not

- Not a subagent or swarm designer: the person approves cards and a done-bar, not a topology.
- Not self-grading: criteria are locked at approval; the AI reviewer (PR cards) or the person
  (review column) grades them.
- Not a parallel board: the cards are ordinary chat-filed cards, owned by the proposing bot.

## Reply to a proposal (obj 902671)

- The reply is an ordinary chat message to the same bot in the same lane, sent with
  `proposal_reply: {id, proposal?}` on `POST /api/agent-chat/agents/:slug/messages` (signed-in
  browser only). The route checks the proposal is this lane's own and still pending
  (`proposalForLane`), saves the person's unsaved hand edits as its current content
  (`saveReplyDraft`) and tags the message `meta.proposal_reply_id`.
- The turn that delivers it shows the model the proposal id and its current content
  (`proposalReplyContext`); later history carries one short label only.
- The bot edits it with the chat tool `revise_proposed_outcome {proposal_id, change_summary, …}`
  (offered wherever `propose_outcome` is). It replaces the SAME `outcome_proposals` row; a field
  left out keeps its value. Additive nullable columns: `revised_at`, `revision_count`,
  `revision_note`. The chat gets one tool line (`meta.outcome_proposal_revised_id`), which makes
  the existing panel reload; it never renders a second panel.
- Refused with a reason: an approved or discarded proposal, a proposal another bot made, one
  made in another chat lane or for another person, a wake (no person to approve), a revision
  that leaves a card with no done-when or criterion, and one that changes nothing.
- Nothing is filed by a reply or a revision. For a proposal that is waiting, Approve is
  unchanged and still the only thing that files and starts its cards.
- Tests: `app/server/src/routes/agent-chat-proposal-reply.test.ts`,
  `app/client/src/components/agent-chat/OutcomeProposal.reply.test.tsx`. Evidence:
  `tests/smoke/proposal-reply-902671/`.
