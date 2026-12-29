# Example: approve email replies before they go out

**The goal.** Someone answers one of your cold emails. Within minutes a drafted reply is waiting
for you. You read it, change a word if you like, and approve it. Only then is it sent. Nothing is
ever sent on its own.

This guide uses **Instantly** as the email tool. The same setup works with any cold-email or
inbox tool that has an API (Smartlead, lemlist, Apollo and others), and with Gmail.

## How it works

1. A scheduled job checks your email tool every few minutes for new replies.
2. For each new reply it writes a draft answer, using what Operation Kit knows about your
   business, your offer and your tone.
3. The draft waits for a person in the place you choose (see "Where you approve" below).
4. When a person approves a draft, as written or edited, the job sends that exact text as a reply
   in the same email thread. A draft nobody approves is never sent.

## What to connect

| What | Where | Why |
|---|---|---|
| Your email tool's API key | **Settings → Secrets**, under a clear name such as `INSTANTLY_API_KEY` | The job reads new replies and, after approval, sends them. You create the key in your email tool's own settings, usually under "API keys". |
| Google Workspace (only for the Google Sheet option) | **Settings → Integrations → New integration → Browse integrations → Google Workspace** | The job writes drafts to a sheet you can edit. |
| Your offer and tone | The **Memory** page | Better drafts. A short page on what you sell, common objections and two or three good past replies is enough. |

## Where you approve

Pick one. You can change it later.

- **A Google Sheet** (best for more than a few replies a day). One row per reply: who wrote, what
  they said, the draft, and an **Approved** column. Edit the draft in the cell, then mark it
  Approved. Your team can share the sheet.
- **Needs you in Operation Kit** (good for a few replies a day). Each draft shows up as a question
  with the reply and the draft. Choose **Send as written** or **Skip**, or answer in your own words
  to send your edited version.
- **Your email tool's own inbox**, if it can hold a draft reply. The draft appears in the thread
  you already work in, and you send it there yourself. Ask the agent to check whether your tool's
  API supports this before you choose it.
- **Gmail**, if replies come to a Gmail inbox. Drafts are saved in Gmail **Drafts**. Agents can
  never send from Gmail; you press Send.

## What to say to the agent

Open **Agents** in the sidebar, pick **Operation Kit Dev**, and type something like:

> We use Instantly for cold email. Whenever someone replies to a campaign, I want a drafted answer
> waiting for approval in a Google Sheet. Write the drafts in our tone, using what you know about
> our offer. Only send a reply after someone marks its row Approved, and send exactly the text in
> the sheet. Never send anything that was not approved. The key is saved as `INSTANTLY_API_KEY`.
> Check for new replies every 10 minutes.

The agent asks a few short questions (which campaigns, who may approve, what to do with an
"unsubscribe" or "not interested" reply), then files the build as a card on your **Board**. When the
work is done, the card tells you what was built and how it was tested. Read it before the job
is switched on.

## What the result looks like

- On **Automations** you see the job and each run: how many replies it found and how many drafts
  it wrote.
- In the sheet, a new row appears for each reply:

  | Received | From | Their reply | Draft | Approved | Sent |
  |---|---|---|---|---|---|
  | 09:12 | Dana at Example Co | "Sounds interesting, what does it cost?" | "Hi Dana, thanks for getting back to me. Pricing depends on…" | ✅ | 09:31 |
  | 09:40 | Lee at Sample LLC | "Not right now, maybe next quarter." | "Totally understand, Lee. I'll check back in…" | | |

- Dana's reply went out at 09:31, in the same thread, after someone approved it. Lee's draft is
  still waiting and will not be sent until someone approves it.

## Good to know

- **Approved means that exact text.** If you edit a draft after approving it, approve it again.
- **Start small.** Try it on one campaign for a week, read the drafts, and tell the agent what to
  change ("shorter", "never offer a discount", "always suggest a call"). It updates the job.
- **Your tool's own rules still apply.** Sending limits, unsubscribe handling and warm-up stay in
  your email tool.
