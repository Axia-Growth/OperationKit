# OperationKit

**Self-hosted, multi-tenant work infrastructure for teams of small to medium-sized businesses.**

**Your work infrastructure. Any model. Your server.**

OperationKit is a capable harness you self-host. **State the problem, approve the breakdown, and the harness owns the plumbing.** You open a card and describe the outcome; for a project, a planner drafts a plan with acceptance criteria for you to approve; then an agent session does the work on your server, through your own accounts, and an independent reviewer checks it before it reaches you. Context, sandboxes, connected accounts, memory and verification are built in, so your time goes on the problem, not on writing agent files. Your history and context live in plain files on infrastructure you own, not inside one AI lab's product.

Run it on Claude today. Point a workload at an open-weight model on your own GPUs tomorrow. The system underneath doesn't change when the model does — see [Why Own Your AI Infrastructure](./Why-Own-Your-AI-Infrastructure) and [Model Portability](./Model-Portability).

## Start here

| If you want to... | Go to |
| --- | --- |
| Understand why self-hosting the infrastructure (not just the model) matters | [Why Own Your AI Infrastructure](./Why-Own-Your-AI-Infrastructure) |
| See which models/engines are supported today vs. on the roadmap | [Model Portability](./Model-Portability) |
| Understand how the pieces fit together | [Architecture Overview](./Architecture-Overview) |
| Browse what's actually built | [Features](./Features) |
| Shape an install by hand with agent files and skills (advanced) | [Skills, Tools & Agents](./Skills-Tools-Agents) |
| Install it on your own server | [Self-Hosting Quickstart](./Self-Hosting-Quickstart) |
| Connect your own agent over MCP | [MCP Connector & Tools](./MCP-Connector-and-Tools) |
| Understand subscription seats vs. your own identity | [Accounts, Subscriptions & Seats](./Accounts-Subscriptions-and-Seats) |
| See what's shipped vs. in progress, right now | [Project Status](./Project-Status) |
| Lock down (or widen) the browser review sessions drive | [Card Browser Lockdown](./Card-Browser-Lockdown) |
| Stop agents merging past branch protection (`gh pr merge --admin`) | [Agent Admin-Merge Guard](./Agent-Admin-Merge-Guard) |
| Find a quick answer | [FAQ](./FAQ) |

## Elsewhere

- Source: [github.com/Axia-Growth/OperationKit](https://github.com/Axia-Growth/OperationKit)
- License: Apache-2.0
- Product docs (in-repo): `docs/product/`
- Agent / HTTP API: `docs/api/`

---

*This wiki is generated from the source-of-truth docs in the private upstream repository and republished through a gated genericization step — see [Self-Hosting Quickstart](./Self-Hosting-Quickstart) for how to run it yourself, and the repo's `scripts/publish-wiki.sh` for how this wiki itself gets published.*
