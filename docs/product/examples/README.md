# Worked examples: connect the tools you already use

Operation Kit does not replace your email tool, your CRM or your database. It is the place where
your agents live, and from there they connect to those tools and do the busywork for you. These
three guides each walk through one common job from start to finish.

| Example | What you get |
|---|---|
| [Approve email replies before they go out](./email-reply-approvals.md) | Every reply that lands in your cold-email tool (Instantly or similar) gets a drafted answer. A person approves or edits it. Nothing is sent on its own. |
| [Keep your CRM up to date](./crm-upkeep.md) | An agent reads your email, meeting notes and call recordings and updates contacts, deals and next steps in your CRM. |
| [Connect your own database](./connect-your-database.md) | An agent reads and updates your own database (for example a custom "brain" of customers, deals or notes). |

Each guide has the same four parts:

1. **The goal**, in one or two sentences.
2. **What to connect**, and where in the app.
3. **What to say to the agent.** You can copy the example request as it is and change the names.
4. **What the result looks like** once it runs.

## Before you start

- Do [Teach Operation Kit your business](../teach-your-business.md) first if you have not. Agents
  do better work when they know who your customers are and how you talk to them.
- You will save one or two keys. Keys always go in **Settings → Secrets**, never in a chat. Agents
  use a key by its name and never see the value.
- You do not need to build anything yourself. You describe the job to the **Operation Kit Dev**
  agent (open **Agents** in the sidebar). It files the build as a card on your **Board**, and the
  card shows you what was built before it goes live.

## Don't see your tool?

The same three steps work for almost any tool with an API: save its key in **Settings → Secrets**,
tell the agent what you want done, and approve what it builds. Tools with a ready-made connection
are listed in **Settings → Integrations → New integration → Browse integrations**. For anything
else, **Make my own** on that page connects it for you. More: [Adding a connector](../../connectors/README.md).
