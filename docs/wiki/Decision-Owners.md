# Decision owners (decision inbox phase 1/3)

Obj 904837. Needs you used to be one shared bucket: an install admin saw every
decision, a member saw decisions on cards they own. Decision owners answer
"who owns this call?" per workspace.

## The switch

`settings.decision_routing_enabled`. No row = **off**. Off, or a workspace with
no owner rows, behaves exactly as before: nothing is assigned, the queue and
the decide check ignore the owner columns, and the decision view has no
`owner` field. Only an install admin signed in to the web app flips it
(Needs you → Decision owners → Switch routing on; `PUT
/api/decisions/owner-routes/enabled`, logged in `setting_changes`).

## The map

Table `decision_owner_routes` (one per workspace + match): a decision **kind**
(`money`, `legal`, `direction`, `sign_in`, `destructive`, `deploy`, the
`askableKind` rule) or **category** (the decision digest's `decisionCategory`)
→ one person, plus optional escalation after N hours to a named person (empty =
the workspace admin). Edited in Needs you → **Decision owners** by an admin of
that workspace or an install admin, in the browser only (`GET/PUT/DELETE
/api/decisions/owner-routes?workspace=`; never an agent key or bearer token).

## Who owns a decision (`resolveDecisionOwner`, `services/decision-routing.ts`)

1. **Hard floor.** Kind money / legal / deploy / destructive, or category
   deploy / outbound_message, goes to the workspace admin (a `user_workspaces`
   admin of it, else the first install admin), unless a row names that exact
   floor kind or category (an explicit delegation to a named person).
2. A matching row: a kind row beats a category row.
3. Else no owner (fallback): today's rule.

An owner is always a person (`users.kind = 'person'`) who is a workspace member
or an install admin. A row whose person no longer qualifies (an agent identity,
removed from the workspace, deleted) is skipped. Assigned when the decision is
raised, and lazily for open decisions with no owner (queue reads and the 15 s
poller sweep). Changing or removing a row re-resolves its open decisions that
have not escalated.

## Needs you and answering

- A member sees the decisions they own, plus what they saw before for
  decisions with no owner.
- An admin sees their own plus unowned ones (**Mine**, the default and the
  badge count) or everything (**All**, `GET /api/decisions/queue?owner=all`).
- Only the owner or an install admin may answer an owned decision; anyone
  else (the card owner, a workspace admin who is not an install admin) gets
  403. An install admin answering someone else's decision is allowed and
  logged: a thread line ("Admin override: …") and an `activity_log` row
  `metadata.kind = 'decision_owner_override'`. The same rule applies to a
  `board:decide` agent key (`planKeyAnswer`, refusal `not_decision_owner`).
- Items show an owner chip ("Yours" / "Owner: name") and an **Escalated** chip.

## Escalation

On the poller's decision sweep (`maybeSweepStaleDecisions`, every 15 s): an
open decision owned through a row with `escalate_after_hours`, unanswered that
long since it was assigned, moves to the escalation person (else the workspace
admin), gets `escalated_at`, and one system line in its thread. Once per
decision. It never answers, sends, deploys or closes anything.

Multiplayer agents (`settings.multiplayer_agents_enabled`) are not read
anywhere here: routing is the same with that switch on or off.

Tests: `app/server/src/routes/decision-owner-routes.test.ts`,
`app/client/src/components/decisions/DecisionOwners.test.tsx`.
