# High Agency: a scheduled wake-up, not a permission

Where: open an agent, then the menu, **Settings**, tab **Autonomy**. High Agency sits under the autonomy levels.
(Before obj 904181 it had a tab of its own. Old links to that tab, `?view=setup&section=high-agency`, now open the
Autonomy tab and scroll to it.)

## What it is, in plain words

High Agency wakes an agent **on a schedule** so it keeps its own work moving without someone asking it to.

- The **level** (1 to 10) sets how often: level 1 wakes once a night, level 10 every hour, and the levels in between
  spread 4 to 21 wakes across the day, in the install timezone.
- On each wake the agent checks its open work: it moves stuck work forward or asks you a decision, closes out the
  cards it owns, and when nothing is open it looks for the next useful thing to do (at most one new project per wake,
  if that option is ticked).
- Each wake is a board card the agent works, so every wake is visible on the board and in Workflows, Executions.

## What it is not

High Agency **does not change what the agent is allowed to do**. It is not "bypass permissions". A woken agent can
only use the access it already has, and it still never sends email, deploys, spends money or publishes a workflow
without you: those go to your decision queue.

How much an agent may do without asking is a separate setting, the **autonomy level** right above it in the same tab
(see [Autonomy Ladder](Autonomy-Ladder.md)): Full access, Full Auto and approvals on your behalf. Level 2 and 3 of the
ladder switch High Agency on as one of their parts; you can also switch it on or off alone here.

## Unchanged

Same settings, same Save, same server routes (`GET|PUT /api/agent-chat/agents/:slug/high-agency`) and same checks as
before. Only the place on screen and the explanation changed. Product background:
`docs/design/HIGH-AGENCY-SUPERVISOR.md` and the High Agency section of `CLAUDE.md`.
