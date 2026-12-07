# Memory rationale audit: "record the why behind decisions"

Card 902339, memory improvement loop 1 (loop tracked in #902335). Docs only: no code, schema, setting or
vault change ships with this file. Written 2026-12-05.

**What this is.** A read-only check of our memory system against one idea: a decision or rule stored
without its *reason* gets enforced out of context. It ends with ranked, ready-to-file build cards.

**Short answer.** Our event log already does the hard part the idea needs: an auditable, append-only
evidence store with sources, authorship and supersession (`docs/design/EVENT-LOG-MEMORY.md`). What is
missing is small and cheap. Rules and profile lines carry **no reason, no "revisit when", no "depends on"
and no "last confirmed" date**. Bots are shown rules as **bare bullet lists**. And three rule stores
(standing outcome rules, bot `profile.md`, the event-log rule resolver) do not talk to each other, so the
conflict logic we built is not what the prompts actually use. Recommendation: build proposals P1–P3 next
(a `why` and `revisit` on every rule, show it in the prompt, route profile rules through one resolver).
Do **not** build a confidence graph now (P9).

---

## 1. The technique, as its author states it

### Sources

| Source | Link |
|---|---|
| Tweet, Daniel Ospina (@_Daniel_Ospina), 2026-12-05 | https://x.com/_daniel_ospina/status/2129224783531307184 |
| Tortoise docs | https://premiselabs.co/tortoise/docs |
| Origin story (blog) | https://premiselabs.co/blog/tortoise-origin-story-agent-memory-is-broken |
| LinkedIn post | https://www.linkedin.com/posts/conductal_tortoise-memory-for-agents-to-remember-activity-7517962798576975873-CJsf |
| PyPI package | https://pypi.org/project/tortoise-graph/ |

The tweet text below is quoted from the card brief (x.com is not readable from this sandbox). The docs,
blog and PyPI page were fetched on 2026-12-05. The LinkedIn post was not fetched; its one point is taken
from the card brief. These are the vendor's own claims, not tested results.

### The claim (tweet, quoted)

- "For agent memory, there's an obsession with recording decisions. But then your agents get a list of
  old decisions and treat them as rules."
- "Bureaucracy is rules out of context. That form was created for a reason; if the system doesn't
  understand the WHY behind that decision, it does dumb enforcement."
- "With Tortoise (memory and reasoning system for agents), I obsess more over articulating the logic
  behind decisions, so when there's a conflict, your agents know what to do and act intelligently.
  Instead of making Frankenstein designs to fit into a list of rules out of context, they can understand
  hierarchies of goals, trade-offs, and dependencies."
- "Tortoise builds a logical model of the domain so each agent and human benefits from the aggregate
  learnings."
- In replies: the logic is encoded "as a graph of arguments that can resolve quantitatively", so a
  conflicted agent can research, add evidence and update the graph.

### How the product implements it (docs, PyPI, blog)

- **Points.** An atomic claim with content, a kind (statement, decision, observation, hypothesis, goal,
  plus domain kinds) and a status: draft, live, deprecated, superseded. Superseded keeps the old claim
  linked to its replacement. Identical content is deduplicated by hash.
- **Edges.** `IMPL` = "source implies target" (support). `NAND` = "source contradicts target",
  recorded "so neither belief is deleted". Also part/whole and provenance edges (`wasDerivedFrom`,
  `aboutSubject`).
- **Confidence.** Computed, not stored: expectation propagation over IMPL/NAND edges gives a mean and
  variance; a wide spread marks a Point "contested". It recomputes when evidence changes.
- **Sources.** Each Point links to the session it came from; PyPI: "every Point keeps its quoted source
  span", so the graph is "an auditable index over unrewritten evidence". Stated hypothesis: "the graph
  is the memory, not the summaries."
- **Why (blog).** "Agent memory systems are filing cabinets: they store facts, they do not reason over
  them." Memory needs "episodic for events, semantic for facts, procedural for workflows", and the
  missing one is "the epistemic, which is the logical connections, the narrative, the consequences."
- **LinkedIn (per card brief).** A changed assumption should propagate to the decisions that depended
  on it.

### What we take from it, and what we do not

Take: (1) a rule without its reason gets applied where the reason does not hold; (2) a decision should
name what it depends on, so a changed premise flags it; (3) contradictions stay visible, never deleted;
(4) every claim points at unrewritten evidence.

Leave for now: the quantitative graph (propagated confidence scores). Our rules are few (tens per
workspace, not thousands), our conflicts are mostly "who said it, and is it still true", and we already
answer "who" deterministically (owner > member > bot). A number on top would be hard to explain to a
non-engineer and hard to test. See P9.

Point (4) we already hold: it is the same bet as #902177 (raw log + search beats pre-summaries). The two
ideas fit: **the event log is the evidence; the gap is a thin "why / scope / depends on / revisit"
layer on the rules that sit on top of it.**

---

## 2. Audit

The five questions for every store: does a stored decision or rule carry its **reason**, its **scope**,
what it **depends on**, when it was **last confirmed**, and what **superseded** it?

### 2.1 Scorecard

| Store (code) | Reason | Scope | Depends on | Last confirmed | Superseded by | Shown to bots as |
|---|---|---|---|---|---|---|
| Event-log rules `rule.set` / `rule.retired` (`services/memory-log/rules.ts`, #902190) | **No.** Only `text` + `subject`; `RuleEventInput` has no why field | Yes: `workspace` / `card:<id>` / `bot:<slug>` (`parseRuleScope`) | **No** | **No.** Only `occurred_at` (when set) | Yes: `supersedes` / `meta.supersedes_uid`, statuses `superseded` / `overruled` / `retired` with `by_event_id` | **Not shown at all.** Only `GET /api/memory/rules` and search hits (`ruleStatusById`, `search.ts:410`) read it |
| Standing outcome rules `outcome_rules` (`db/schema/outcome-intake.ts:47`, obj 901764) | **No.** Columns: `text`, `applies_to` (`pr`/`all`), `created_by`, `source_proposal_id` | Workspace only, plus `pr`/`all` | No | No (`created_at` only) | Deleted (`deleted_at`) only; no replace link | Bare bullets: `standingRulesPromptLines` (`services/outcome-intake.ts:373`) renders `- Every pull request: <text>` |
| Bot `profile.md` (`services/agent-chat/bot-memory.ts`, obj 901500) | **No.** Format is `- YYYY-MM-DD: <the rule or decision, in one sentence>.` (`PROFILE_LINE_FORMAT`, line 81) | Implicit: the bot's folder | No | The date is "set or last replaced"; nothing marks re-confirmation | **Overwritten.** Prompt tells the bot to "REPLACE the old line … Never keep both" (line 437). History survives only in the event log if backfilled | Whole file in the system prompt every turn (`botMemoryPromptBlock`) |
| Decisions `decisions` (`db/schema/decisions.ts`, obj 901059) | **Yes, best of all stores:** `context`, per-option pros/cons, `recommended_why`, `decision_note` for an own answer | Card / loop / workspace | No | `decided_at` | No link to a later decision on the same question | Raising bot gets them; `decision-log.md` (`services/decisions.ts:655`) **drops `recommended_why` and pros/cons** |
| Vault decision docs (`decisions/*.md`, vault capture) | Yes, in prose (Rationale / Alternatives / Implications sections) | Prose | Prose only | No | No (a later doc may contradict silently) | Only via KB search hits; ingested as `note.decision_doc` (`backfill/vault-notes.ts`) |
| Card text rules (description / completion goal "FORBIDDEN", "HARD REQUIREMENT") | Rarely | The card | No | No | Only by the owner-precedence block (`buildOwnerPrecedenceBlock`, obj 900452) | Verbatim card text |
| Prompt-coded standing rules (e.g. `SOURCING_AUTHORITY`, `STATUS_CLAIM_RULES`, `BOT_CHORE_RULE_LINES`) | **Often yes**: several embed the incident that caused them | Code-defined | n/a | Code review | Git history | Verbatim |

### 2.2 Per subsystem

**Event log store and redaction** (`memory-log/store.ts`, `redact.ts`, #902180). Append-only by trigger;
corrections are new rows with `supersedes`. This is exactly Tortoise's "unrewritten evidence" and
"contradictions stay visible". Nothing to change for this audit. Redaction runs before a row exists, so
a `why` field added later is redacted for free if it goes through `appendEvents`.

**Rule capture and resolver** (`memory-log/rules.ts`, `ingest/sources-decisions.ts`, #902190). Strong on
*who*: rank is re-derived from the stored row (`authorOfRow`), so a bot row claiming `owner` stays rank 3;
a lower-ranked replace is itself `overruled`. Weak on *why*:
- `RuleEventInput` (rules.ts) has `text`, `subject`, `scope`, `raw_ref`, `supersedes` — no reason,
  no depends-on, no revisit.
- Outcome rules are ingested with `subject: outcome rule <id>` (`outcomeRuleSubject`, sources-decisions.ts
  line 257). Every saved rule is its own subject, so **two outcome rules can never be detected as
  conflicting**. The resolver's conflict step never fires for the one owner-ranked source that exists today.
- `EVENT-LOG-MEMORY.md` §10 says the "save as rule" action and the owner-confirm flow "are not built".
  So today rank-1 rules come only from `outcome_rules`.

**What happens on a conflict today.** In the resolver: best rank, then narrower scope, then newest,
others marked `overruled` / `superseded` with the winning event id. **But no prompt calls the resolver.**
`grep effectiveRules` finds only `routes/memory.ts:174` and `search.ts`. In the prompts:
- worker/reviewer get outcome rules as a flat list (no ranking needed, all owner-written);
- chat bots get `profile.md` verbatim — bot-written lines, rank 3 by the design (§10: "bot / worker —
  profile line, card text"), presented under the heading "how <person> wants things done";
- card text vs a verified owner message is settled by prose (`buildOwnerPrecedenceBlock`), not data.
So the model resolves every conflict in its head, with no reasons to weigh.

**What happens when a premise changes.** Nothing for rules: there is no `depends_on` and no
`revisit_when`. For *notes*, `verifyNoteCites` (`memory-log/cite-verify.ts`) marks a line `⟨newer: …⟩`
when a cited card or decision has events after the cite (`CARD_CHANGE_KINDS`). That is the one
premise-change check we have, and it is good. Limits: it is off unless `settings.memory_cite_marks='1'`
(note-marks.ts line 3); it only knows *cards and decisions* moved, not settings, deploys or PRs as
premises; and profile lines usually have no cite (the format above has no `[src: …]` slot), so they come
back `uncited`, not `newer`.

**Index layer** (`memory-log/index-layer.ts`, #902186). Points `rule` entities at `rule.set` events by
subject (`extractEventRefs`, line 181). Explicitly does not decide which rule is in force — correct.
Inherits the "one subject per outcome rule" problem.

**Vault notes as derived views** (`derived-notes.ts`, #902187). Journal lines are derived and cited.
`profile.md` is "not generated (lasting rules are judgement)" (derived-notes.ts line 11). Right call,
but it means the profile is the one memory file with no server check on what it claims.

**Backfill** (`backfill/vault-notes.ts`, #902189). Profile lines become `note.profile` events, **not**
`rule.set`. So bot rules are searchable but invisible to the rule resolver: a bot profile line that
contradicts an owner outcome rule is never marked `overruled`.

**Retention / privacy** (#902185). Purges are ledgered; a purge of a cited source would leave a rule's
`raw_ref` dangling. `cite-verify` would show `missing`. Acceptable; noted so a `why` field never copies
call quotes (`withholdCallQuotes` applies to any export into the vault).

**Nightly pointer pass** (`consolidate.ts`, #902188). Adds deduped journal lines; never touches rules or
profile. No re-confirmation pass exists ("is this rule still true?").

**Health + recall eval** (`health.ts`, `recall-eval.ts`, `docs/evals/memory-recall/`, #902191). Counts
events, redactions, query latency. **No count of rules without a reason / source / revisit date**, and
`questions.json` has **no rule-conflict or premise-change case** (grep for "rule"/"conflict" finds none).
What is not measured will rot.

**memory_search / memory_sql** (#902183). Rule hits carry `rule.status` from the resolver. Off unless
`memory_tools_enabled='1'`; the chat-bot `memory` tool and worker prompt block are listed as follow-ups,
so bots cannot use this today. (The live settings of this install cannot be read from the sandbox.)

**Bot profile loaded every turn** (`bot-memory.ts`). Bare dated lines; cap 8,000 chars. No why, no scope,
no expiry, no source. The prompt tells the bot to replace a changed line, so the old reason (if any)
disappears from the file.

### 2.3 Owner-typed vs bot-written rules

| | Tracked how | Where it fails |
|---|---|---|
| Owner typed in the browser (outcome rule save, decision pick, verified message) | Server-derived author, rank 1 (`ruleAuthorship`: `owner_click`, `owner_decision`, `verified_owner_message`) | Only `outcome_rules` and decisions are captured. A rule Operator types in chat ("never X") lands in `profile.md` **as a bot-written line** with no link to his message |
| Bot-written | Rank 3, can never beat an owner rule in the resolver | The resolver is not in the prompt path, and profile lines are not `rule.set`, so the guarantee holds in the log but not in what the bot reads |
| Card text written by another agent | No author tracking; prose precedence block | #900446 (below) |
| Proposed, not confirmed | Prose only (`profile-proposed.md` header "NOT in force until Operator agrees") | No status, no expiry; see F4 |

---

## 3. Failure examples from our own history

Board reads are refused from a jailed card (403 on `GET /api/internal/objectives/:id` and
`/memory-log/search`), so these come from the repo docs and the operationkit knowledge base, with card ids.

**F1. A card rule beat the owner's typed instruction — #900446 (2026-11-09).** A bot-written `FORBIDDEN`
line in `completion_goal` blocked the owner's typed "run memo23/bbb-scraper now", because the precedence
rule sat before the completion goal and its flag was never on (CLAUDE.md, obj 900452). The forbidden line
had no recorded reason (it was about a paid Apify invoice), so the session could not see the reason no
longer applied. *Why-gap:* rule without reason and without "revisit when the invoice is paid".

**F2. A concern re-raised after the owner overruled it — #900184.** A sourcing session refused a public
Cloudflare-gated page, and refused again after the owner said continue
(`docs/wiki/Public-Web-Sourcing-Policy.md`). The decision ("continue") existed; its scope and why did not
reach the next turn. Fix shipped as a prompt rule ("never refuse the same thing twice"). *Why-gap:* a
decision stored as an event, not as a scoped rule with its reason.

**F3. A stale note treated as current — #902142.** A KB note stated a fact that had changed; nothing said
when or where it came from (`EVENT-LOG-MEMORY.md` §1). Fixed for notes by cites + `⟨newer⟩` marks
(#902187). *Still open:* profile rules have no cite slot, so the same failure can recur there.

**F4. A plan stored as a lasting rule, and a proposal that never expires — Dev bot profile.** Live
`workspaces/operationkit/bots/operation-kit-dev/profile.md` has one line, dated 2026-11-26: build #901865
→ #901870 in order, one at a time. That is a sequence with an end, stored as a "lasting rule" and loaded
into every Dev turn; it has no "revisit when #901870 is done". Next to it, `profile-proposed.md` (drafted
2026-11-20 by wake #901663) holds seven rules marked "NOT in force until Operator agrees", 15 days old, with
no status in any store and rules like "Dev does not touch PR 645" with no reason given.

**F5. A merged fix believed deployed, so the decision was re-proposed — obj 705463 and siblings
(2026-08-16), and #720033 (2026-10-31).** Distillations re-proposed a fix already on `origin/main`
(705463), and a P1 was reported "shipped" while its PR was still open (720033) (CLAUDE.md "Deploy-from-main
discipline"). Both are decisions whose premise ("it is live") was never checked. *Why-gap:* no
`depends_on` (PR merged AND deployed) and no re-check when the premise changes.

---

## 4. Ranked proposals

Ranked by (failures it prevents) ÷ (effort + risk). S = under a day for one card, M = 1–3 days,
L = a week or more. Every card below is docs-referenced, PR-only, no deploy by the worker.

### P1. Every rule carries `why` and `revisit` (event log + outcome rules) — S/M

- **Fixes:** F1, F2, F4. A rule with its reason can be applied with judgement; a rule with a revisit
  trigger stops being enforced after its premise ends.
- **Risk:** low. Optional for old rows; required only on the new write paths. Bad `why` text is
  untrusted prose → goes through the redactor.
- **Schema change:** yes, additive: `outcome_rules.why TEXT`, `outcome_rules.revisit TEXT` (nullable).
  Event-log rules use `meta` (no schema change).
- **Build card:**
  - *Title:* Rules carry their why and when to revisit (outcome rules + event-log rules)
  - *Description:* Add optional `why` (one sentence: the reason) and `revisit` (one line: a date
    `YYYY-MM-DD`, or a condition like "when #901870 is done") to `RuleEventInput` in
    `services/memory-log/rules.ts` (stored as `meta.why` / `meta.revisit`, returned on `RuleView`), and
    nullable columns `why`, `revisit` on `outcome_rules`. The outcome-rule save path and `propose_outcome`
    standing rules ask for `why` (required in the UI for new rules; old rows stay null). The
    `outcome_rules` ingester copies both into `meta`. Redact both through the existing writer. No prompt
    change in this card (P2 does that).
  - *completion_goal:* A rule saved from the app with a why and revisit shows both in
    `GET /api/memory/rules`; an old rule without them still loads; tests green.
  - *Files:* `app/shared/memory-log.ts` (RuleView), `services/memory-log/rules.ts`,
    `services/memory-log/ingest/sources-decisions.ts`, `db/schema/outcome-intake.ts`,
    `services/outcome-intake.ts`, `routes/agent-chat-outcome-intake.ts`,
    `client/.../agent-chat/OutcomeProposal.tsx`, `docs/wiki/Event-Log-Rules.md`.
  - *Tests:* `rules.test.ts` (why/revisit round-trip, missing = null), `sources-decisions.test.ts`
    (ingest copies fields), an outcome-intake route test (new rule without why → 400 from UI path).

### P2. Show the why next to each rule in the prompt — S

- **Fixes:** the core complaint ("a list of old decisions treated as rules"). Lets the model weigh a rule
  instead of obeying it blindly.
- **Risk:** low; slightly longer prompts. Byte-identical when no rule has a why (keeps the existing
  "no rules = unchanged" invariant).
- **Schema change:** no (needs P1 data).
- **Build card:**
  - *Title:* Render each standing rule with its why and revisit line in worker, reviewer and bot prompts
  - *Description:* In `standingRulesPromptLines` (`services/outcome-intake.ts`) render
    `- <text> — why: <why> (revisit: <revisit>)` when present; rules with no why get `(no reason
    recorded)`. Add one sentence to the block: "If a rule's reason clearly does not apply to this card,
    follow the rule anyway and say so in your summary, or raise a decision; never silently skip it."
    Mirror for the reviewer: a rule whose why does not apply is still graded, but the reviewer notes it.
    In `bot-memory.ts` change `PROFILE_LINE_FORMAT` to
    `- YYYY-MM-DD: <rule>. Why: <reason>. Revisit: <date or condition>. [src: …]` and tell the bot to
    keep the why when it replaces a line.
  - *completion_goal:* A worker prompt for a card in a workspace with a rule that has a why contains the
    why on the same line; a workspace with no rules produces a byte-identical prompt.
  - *Files:* `services/outcome-intake.ts`, `services/agent-chat/bot-memory.ts`,
    `services/session-reviewer-prompt.ts`, `docs/wiki/Outcome-First-Intake.md`, `docs/wiki/Bot-Memory.md`.
  - *Tests:* outcome-intake prompt-line test (with/without why, byte-identical baseline),
    `bot-memory.test.ts` format line, reviewer-prompt snapshot.

### P3. One rule path: profile rules become `rule.set` and the prompt reads the resolver — M

- **Fixes:** the split-brain in §2.2: owner-beats-bot holds in the log but not in what bots read. F1/F4.
- **Risk:** medium: changes what every chat turn shows. Behind a setting (`memory_rules_in_prompt`,
  off by default).
- **Schema change:** no.
- **Build card:**
  - *Title:* Bot profile rules go through the rule resolver, and the prompt shows rank and status
  - *Description:* When a bot writes `profile.md` (the `contentForKbWrite` path in `services/memory-log/bot-memory-redact.ts`), diff old vs new lines and
    record each added/changed line as `rule.set` with `scope: bot:<slug>`, author from server provenance
    (bot unless the turn carries a verified owner message whose text matches, which stays rank 3 per
    §10 "proposed from [src], not confirmed"), and `supersedes_uid` for a replaced line. With
    `settings.memory_rules_in_prompt='1'`, `botMemoryPromptBlock` adds a short "Rules in force" list
    from `effectiveRules(ws, {bot})` with author and why, and lists overruled profile lines as
    "overruled by <owner rule> [src]". Fix the outcome-rule subject (`outcomeRuleSubject`) so a rule's
    subject is its normalized text, not its id, so conflicts can be found. Off = byte-identical.
  - *completion_goal:* A profile line that contradicts an owner outcome rule on the same subject is
    shown as overruled in the bot prompt when the setting is on; off = unchanged prompt.
  - *Files:* `services/agent-chat/bot-memory.ts`, `services/memory-log/rules.ts`,
    `services/memory-log/ingest/sources-decisions.ts`, `services/agent-chat/tools.ts` + `services/memory-log/bot-memory-redact.ts` (`contentForKbWrite`, the write_doc hook),
    `docs/wiki/Bot-Memory.md`, `docs/wiki/Event-Log-Rules.md`.
  - *Tests:* `rules.test.ts` (profile line vs owner rule → overruled), `bot-memory.test.ts`
    (setting off = byte-identical; on = rules list), ingest test for the subject change (existing ids
    keep their uids).

### P4. A recall-eval case for conflicts and changed premises — S

- **Fixes:** nothing measures this today (§2.2). Cheap, model-free, and guards P1–P3.
- **Risk:** none (test only). **Schema change:** no.
- **Build card:**
  - *Title:* Recall eval: rule conflict and changed-premise cases
  - *Description:* Add to `docs/evals/memory-recall/fixture-log.json` and `questions.json`: (a) owner
    rule vs newer bot rule on the same subject → expect the owner rule effective and the bot rule
    overruled; (b) a bot retire of an owner rule → overruled; (c) a note line citing a card that later
    moved → `newer`; (d) once P1 lands, a rule with `revisit` in the past → flagged. Grade in
    `recall-eval.ts` with exact expectations; update the README results table.
  - *completion_goal:* `recall-eval.test.ts` runs the new cases and pins their results.
  - *Files:* `docs/evals/memory-recall/*`, `services/memory-log/recall-eval.ts`, `recall-eval.test.ts`.
  - *Tests:* the eval itself.

### P5. Flag rules with no source, no why, or a revisit date that has passed — S

- **Fixes:** F4 (stale plan in the profile), F1 (orphan FORBIDDEN lines). Makes rot visible.
- **Risk:** low; counts and marks only. **Schema change:** no.
- **Build card:**
  - *Title:* Mark rules with no reason, no source or a passed revisit date, in the prompt and on the health panel
  - *Description:* Extend `note-marks.ts` / `cite-verify.ts` so a profile line with no `Why:` gets
    `⟨no reason⟩` and one whose `Revisit:` date is past (or whose revisit condition names a card now
    done/cancelled) gets `⟨revisit due⟩`, behind the existing `memory_cite_marks` setting. Add counts
    (`rules_without_why`, `rules_without_source`, `rules_revisit_due`) per workspace to
    `GET /api/memory/status` (counts only, same privacy rule as today).
  - *completion_goal:* A profile line dated with a past revisit shows `⟨revisit due⟩` in the prompt copy
    only (file unchanged) and the health panel counts it.
  - *Files:* `services/memory-log/cite-verify.ts`, `note-marks.ts`, `health.ts`,
    `shared/memory-cite.ts`, `docs/wiki/Memory-Health.md`.
  - *Tests:* `cite-verify` tests for both marks; `health` test that the JSON holds counts, no rule text.

### P6. Keep the decision's why in the decision log — S

- **Fixes:** we already collect `recommended_why`, pros/cons and own-answer notes, then drop the why when
  writing `decisions/decision-log.md`. F2, F5.
- **Risk:** low; the file gets longer (cap per entry). **Schema change:** no.
- **Build card:**
  - *Title:* Decision log keeps the reason: recommended_why and the chosen option's pros and cons
  - *Description:* In `services/decisions.ts` (decision-log renderer, ~line 677) add
    `**Why recommended:** <recommended_why>` and, for the chosen option, `**Chosen because:** <pros>;
    **accepted cost:** <cons>`, one line each, clipped to 300 chars, still through `redactDecisionText`.
  - *completion_goal:* A decided decision with recommended_why renders it in decision-log.md.
  - *Files:* `services/decisions.ts`, `docs/wiki/Decision-Briefings.md`.
  - *Tests:* decision-log render test (with/without why, redaction still applied).

### P7. "Save as rule" from an owner message, with why and revisit — M

- **Fixes:** today a rule Operator types in chat becomes a bot-written profile line (§2.3). This is the
  missing capture path named in `EVENT-LOG-MEMORY.md` §10 (a).
- **Risk:** medium (new UI action; must be browser-cookie owner only). **Schema change:** no (`recordRule`
  exists).
- **Build card:**
  - *Title:* Save as rule: turn an owner's chat or card message into an owner-ranked rule with its why
  - *Description:* Add a "Save as rule" action on a VERIFIED owner message (bot chat and card chat).
    It opens a small form: the rule (prefilled from the message), why (required), scope (workspace /
    this bot / this card), revisit (optional). Server route (cookie admin only, never an agent key)
    calls `recordRule` with provenance `{kind:'sender', sender}` from the stored message stamp. Also
    "Confirm" on a bot-proposed rule (§10 (b)) re-records it as owner-ranked, superseding the bot row.
  - *completion_goal:* An owner saves a message as a rule and it appears as rank 1 in
    `GET /api/memory/rules` with its why; an agent key gets 403.
  - *Files:* new `routes/memory-rules-save.ts`, `services/memory-log/rules.ts`,
    `client/.../agent-chat/*` message menu, `server/src/middleware/agent-key-guard.ts` (off-surface),
    `docs/wiki/Event-Log-Rules.md`.
  - *Tests:* route test (owner cookie ok, member = rank 2, key 403, forged stamp text = not owner),
    `rules.test.ts` confirm flow.

### P8. Depends-on links for decisions and rules (premise propagation, no scores) — M/L

- **Fixes:** F5 and the LinkedIn point: when a premise changes, flag what depended on it.
- **Risk:** medium; a wrong link causes noise. **Schema change:** no (`meta.depends_on` refs in the
  cite format, e.g. `[dep: card #N · pr N · setting X]`).
- **Build card:**
  - *Title:* Rules and decisions name what they depend on; the log flags them when it changes
  - *Description:* Let `rule.set` and decision raises carry `meta.depends_on` as cite refs
    (`shared/memory-cite.ts` grammar). Reuse `verifyNoteCites`' change detection, extended with
    `setting.changed`, `deploy.result` and PR merge kinds, to mark a rule or decision `premise changed`
    in the resolver output and in the prompt (P2 line). No scores; one boolean + the changing event.
  - *completion_goal:* A rule depending on a setting is marked `premise changed` after a
    `setting.changed` event for that key; the eval (P4) has a case for it.
  - *Files:* `shared/memory-cite.ts`, `services/memory-log/cite-verify.ts`, `rules.ts`,
    `shared/memory-log.ts`, `docs/wiki/Event-Log-Rules.md`.
  - *Tests:* cite-verify and rules tests for each premise kind; eval case.

### P9. Do nothing graph-shaped (keep it simple) — recommended for now

- **What:** do not build Tortoise-style Points, IMPL/NAND edges or propagated confidence scores; do not
  adopt the product.
- **Why it is the honest answer:** our rule count is small, our hard question is authority and staleness
  (both answered deterministically by P1–P5 and the existing resolver), and a probability on a rule is
  hard for a non-engineer to audit. Our log already gives the "unrewritten evidence" half.
- **Revisit when:** P1–P5 ship and the health panel shows more than ~200 effective rules in one
  workspace, or the recall eval shows conflicts the rank/scope/newest order gets wrong.
- **Build card:** none.

### P10. Monthly "still true?" re-confirmation sweep — S/M (optional)

- **Fixes:** "last confirmed" (the one scorecard column nothing fills).
- **Risk:** low, but adds asks to Needs You; keep it batched to one decision per bot per month.
- **Schema change:** no (`rule.confirmed` could be a new event kind in `MEMORY_EVENT_KINDS`).
- **Build card:**
  - *Title:* Monthly rule check: one decision per bot listing rules not confirmed in 60 days
  - *Description:* Host-only monthly job lists effective owner and bot rules with no `rule.confirmed`
    or `rule.set` in 60 days, plus every `revisit due` rule, and raises ONE decision briefing per bot
    (keep all / drop some / edit). A "keep" writes `rule.confirmed` events through `appendScopedEvents`.
    Off unless `settings.memory_rule_review_enabled='1'`.
  - *completion_goal:* With the setting on and one stale rule, one decision is raised; keeping it writes
    a confirmed event; off = no rows read.
  - *Files:* new `services/memory-log/rule-review.ts`, `shared/memory-log.ts` (kind), `index.ts` timer,
    `docs/wiki/Event-Log-Rules.md`.
  - *Tests:* rule-review test (off = no reads; stale → one decision; keep → event), kind-list test.

### Summary table

| Rank | Proposal | Effort | Risk | Schema change | Fixes |
|---|---|---|---|---|---|
| 1 | P1 why + revisit on rules | S/M | Low | Additive columns on `outcome_rules` | F1, F2, F4 |
| 2 | P2 show why in prompts | S | Low | No | core claim |
| 3 | P4 eval cases | S | None | No | guards all |
| 4 | P5 flag no-why / no-source / revisit-due | S | Low | No | F4, F1 |
| 5 | P6 decision log keeps the why | S | Low | No | F2, F5 |
| 6 | P3 one rule path into prompts | M | Medium | No | F1, F4 |
| 7 | P7 save as rule | M | Medium | No | §2.3 gap |
| 8 | P8 depends-on + premise change | M/L | Medium | No | F5 |
| 9 | P10 re-confirmation sweep | S/M | Low | No (new kind) | last confirmed |
| — | P9 no graph now | — | — | — | keeps it simple |

---

## 5. Recommended order and next loop card

1. **Loop card 2 builds P1 + P2 + P4 together** (one PR): the fields, the prompt line, and the eval
   cases that prove it. Small, low risk, directly answers the tweet's complaint.
2. **Loop card 3: P5 + P6** (marks and health counts; decision log keeps its why).
3. **Loop card 4: P3**, behind its setting, then turn it on after one week of reading the prompts.
4. **Then P7**, then **P8** once P4's eval has premise cases to grade against.
5. **P10** only if the health counts from P5 show rules going stale.
6. **P9 stays the answer on graphs** until its revisit condition is met.

One cleanup that needs no code and Operator's word only: Dev's `profile-proposed.md` (F4) has waited since
2026-11-20. It should be accepted, edited or dropped; that is a product decision for him, recorded here
rather than acted on (this card does not edit live data).
