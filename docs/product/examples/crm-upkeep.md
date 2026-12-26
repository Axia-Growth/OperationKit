# Example: keep your CRM up to date

**The goal.** Your CRM stays current without anyone typing into it. After a call, an email thread
or a meeting, an agent updates the right contact and deal: what was said, the new stage, and the
next step with a date.

This works with any CRM that has an API or a connection: HubSpot, Pipedrive, Salesforce, Attio,
Twenty, Close and others. The examples below say "your CRM".

## What to connect

| What | Where | Why |
|---|---|---|
| Your CRM | **Settings → Integrations → New integration → Browse integrations**. HubSpot has a ready-made connection ([guide](../../connectors/guides/hubspot.md)). If your CRM offers an MCP server, add it on the same page with **Any remote MCP server**. Otherwise save its API key in **Settings → Secrets** (for example `CRM_API_KEY`). | The agent reads and updates contacts, companies and deals. |
| Email | **Settings → Integrations → Google Workspace** (Gmail) or Microsoft 365 | The agent reads recent threads with your contacts. It only reads; it never sends. |
| Meeting notes | Your notes tool's API key in **Settings → Secrets** (for example `GRANOLA_API_KEY`), or add notes on **Memory → Calls → Add a transcript** | What was agreed in each meeting. |
| Call recordings | **Memory → Calls**: add a transcript file (`.vtt`, `.srt` or `.txt`), or ask the agent to connect your call recorder | What was said on calls. |

Tip: write a short page in **Memory** called "How we use our CRM": your deal stages, which fields
matter, and what counts as a "next step". The agent follows it, so every update looks the same.

## What to say to the agent

Open **Agents** in the sidebar, pick **Operation Kit Dev**, and type something like:

> I want our CRM kept up to date automatically. Every evening, look at today's emails, meeting
> notes and call transcripts with customers and prospects. For each one, find the contact and deal
> in the CRM and update it: a two-line summary of what happened, the deal stage if it changed, and
> the next step with a date. If you can't tell which contact or deal it belongs to, don't guess:
> list it for me to sort out. Show me a week of suggested updates before you start writing to the
> CRM.

The agent asks a few short questions (which CRM, which pipeline, who owns which deals), then files
the build as a card on your **Board**.

## What the result looks like

- **Week one, suggestions only.** Each evening the agent posts a short list for you to check:

  > **Example Co (Dana Smith)** · deal "Example Co pilot"
  > - Call today: Dana wants pricing for 10 seats and a security questionnaire.
  > - Stage: Discovery → Proposal
  > - Next step: send proposal and questionnaire by Friday
  >
  > **Not matched (1):** an email from lee@sample.example. No contact with that address yet. Create one?

- **After you say "go".** The same updates are written straight into the CRM: a note on the
  contact, the new stage on the deal, and a task with the due date. The agent's daily summary
  tells you what it changed and links to each record.
- **Unsure items still come to you.** Anything it could not match, or a change it was unsure
  about, shows up in **Needs you** instead of being guessed.

## Good to know

- **Nothing is sent to your contacts.** This job only reads email and calls and writes to your
  CRM. Replying to people is a separate job; see
  [Approve email replies before they go out](./email-reply-approvals.md).
- **It can add more sources later.** Calendar invites, form fills or a shared inbox can be added
  by asking the agent.
- **The CRM stays the source of truth.** The agent does not copy your CRM data into Operation Kit.
  It looks things up in the CRM each time.
