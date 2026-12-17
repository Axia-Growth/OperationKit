# Example: connect your own database

**The goal.** You already keep important information in your own database: a custom "brain" of
customers, deals, notes or products. You want an agent that can look things up in it, and keep it
up to date as work happens, without copying the data into Operation Kit.

This works with most databases and hosted data tools: Postgres, MySQL, Supabase, Airtable, a
Google Sheet, or your own app's API.

## What to connect

Pick the way your database is easiest to reach:

| Your database | How to connect it |
|---|---|
| Has an MCP server (many hosted databases do) | **Settings → Integrations → New integration → Browse integrations → Any remote MCP server**. Paste its address, add the key it needs, press **Save and test**. More: [MCP servers](../../connectors/MCP-SERVERS.md). |
| Supabase or Airtable | Follow the guide: [Supabase](../../connectors/guides/supabase.md), [Airtable](../../connectors/guides/airtable.md). |
| Postgres, MySQL or another database | Save the connection string in **Settings → Secrets** under a clear name, for example `BRAIN_DATABASE_URL`. |
| Your own app's API | Save its API key in **Settings → Secrets**, for example `BRAIN_API_KEY`. |

**Use a limited login.** Give Operation Kit its own database user, not your admin login. Start
with a user that can only read. When you want the agent to update data, give that user write
access to just the tables it needs, and never the right to delete tables.

Then tell agents where things are. Write a short page in **Memory** that says which tables hold
what, which key name reaches them, and anything easy to get wrong ("dates are UTC", "status 4
means cancelled"). Operation Kit calls this the [data-access map](../../knowledge-base/data-access-map.md).
Every agent in the workspace reads it before querying, and flags it when something has changed.

## What to say to the agent

Open **Agents** in the sidebar, pick **Operation Kit Dev**, and type something like:

> Our "brain" is a Postgres database with customers, deals and meeting notes. The connection string
> is saved as `BRAIN_DATABASE_URL`, and that login can read everything and update the `deals` and
> `notes` tables. Please write the data-access map for it. Then set it up so agents can answer
> questions from it, and add a note to the right customer after every client call. Don't copy the
> data into the knowledge base, and don't delete anything.

The agent asks a few short questions, then files the work as a card on your **Board**. The card
looks at your tables, writes the map, and tests one read and one update.

## What the result looks like

- **A data-access map page** in **Memory**, for example:

  > **Brain (Postgres)** · key `BRAIN_DATABASE_URL`
  > - `customers`: one row per customer. `status`: active, paused, churned.
  > - `deals`: one row per deal, linked to `customers.id`. Amounts are in cents.
  > - `notes`: free-text notes, linked to a customer. Agents may add rows here.

- **Answers from live data.** Ask any agent "Which active customers have a deal over 10,000 and no
  note in the last 30 days?" and it queries the database and answers with the list. The numbers
  are current because nothing was copied.
- **Updates as work happens.** After a client call, a new row appears in `notes` for that customer,
  with a short summary and a link back to the call.
- **Changes come to you first if you want.** You can ask for updates to wait in **Needs you** for
  approval, and switch that off once you trust them.

## Good to know

- **Your data stays in your database.** Operation Kit stores the instructions (the map), never
  copies of your rows.
- **Keys stay hidden.** Agents use the key by its name. They never see or print the value.
- **Want your database to be the brain for your other AI apps too?** Connect Claude or ChatGPT to
  Operation Kit and they reach the same agents and knowledge: [Connect your AI](../../CONNECT-YOUR-AGENT.md).
