# Teach Operation Kit your business

Your new install knows nothing about your business yet. Before you ask it to do real work, give it
what you already know: your notes, documents, past AI chats and call transcripts. This page is the
fastest way to do that.

**The short version**

- Open the **Operation Kit Dev** agent and say you want to fill your knowledge base from the tools
  you already use.
- List where your knowledge lives today: Notion, Google Drive, past AI chats, call transcripts,
  files on your computer, your own database.
- Connect each tool (usually with an API key), or export it to files when it has no connection.
- Ask the agent to build and organize the knowledge base. It files the work as a card and the
  content is pulled in, sorted into linked pages and made searchable.
- Check the result on the **Memory** page.

You do not need to write lots of note files by hand first. Give Operation Kit the sources you
already have and let it do the sorting.

---

## 1. Start in the Operation Kit Dev agent

1. Click **Agents** in the sidebar.
2. Pick **Operation Kit Dev** in the list. (It is the built-in setup agent. If your install uses its
   own brand name, it is called "*your brand* Dev".)
3. Type something like:

   > I want to fill the knowledge base from the tools we already use. Our notes are in Notion, our
   > documents are in Google Drive, and we have a year of ChatGPT chats and sales call transcripts.
   > Tell me how to connect each one, then pull it all in and organize it.

The agent asks a few short questions, tells you how to connect each tool, and then files the
import as a card on your **Board** so the work runs in the background. It never asks you to paste
a password or key into the chat: keys always go in **Settings → Secrets**.

Tip: the agent learns as you talk. What it learns about your business is saved as a short
business profile in your knowledge base, so you do not have to repeat yourself later.

## 2. List where your knowledge lives

Most businesses have their knowledge spread over a few places. Tell the agent which of these you
use:

| Where it lives | Examples |
|---|---|
| Notion | wiki pages, SOPs, project notes, meeting notes |
| Google Drive | Docs, Sheets, Slides, PDFs, shared folders |
| Past AI chats | your Claude or ChatGPT history |
| Call transcripts | sales and client calls, team meetings (Granola, Zoom, Google Meet, any `.vtt`, `.srt` or `.txt` file) |
| Files on your computer | Word, PDF, Excel, CSV, PowerPoint, text and markdown |
| Your own database or CRM | customer lists, orders, deals |

## 3. Connect each tool, or export it

For each tool there are two ways in. Use a connection when there is one; export to files when
there is not.

**Notion.** Notion connects through its API. The agent walks you through it: you create an
integration key in Notion, give that integration access to the pages you want imported, and save
the key in **Settings → Secrets** under a clear name (for example `NOTION_API_KEY`). The import
card then reads those pages through the API. You can also export pages from Notion (Markdown or
HTML) and drop the files in, as in "Files" below. More on Notion:
[Connect Notion](../connectors/guides/notion.md).

**Google Drive.** Go to **Settings → Integrations**, press **New integration**, then
**Browse integrations**, pick **Google Workspace** and press **Sign in with Google**. Jobs you
start can then find and read your Drive files as you. Or download a folder from Drive and drop the
files in. More: [Connect Google Workspace](../connectors/guides/google-workspace.md).

**Past AI chats.** Export your history from Claude or ChatGPT (each has a "Export data" option in
its settings and emails you a zip). Then on the **Memory** page press **Import files** and open the
**Import chats & calls** tab.

**Call transcripts.** On the **Memory** page press **Calls** and use **Add a transcript**, or add
them under **Import files → Import chats & calls**.

**Files on your computer.** On the **Memory** page press **Set up**. Drag whole folders onto the
page (or use **Choose folder**), then press **Start setup**. Not sure yet? **Try with sample files**
shows you the result on made-up data first. Full guide:
[How to set up your knowledge base](../knowledge-base/setup-agent.md).

No **Import files** button on the **Memory** page? File import comes with the `knowledge-import`
starter pack, which a new install switches on by default (`STARTER_PACKS="knowledge-import"` in
`client.conf`). Whoever runs the server can switch it on later with
`scripts/starter-pack.sh enable knowledge-import --workspace <workspace>`. **Set up** works either way.

**Your own database or CRM.** Do not copy the data in. Instead, have the agent write a short
"where our data lives" page that tells jobs which system holds what and how to look it up. Store
the database or CRM key in **Settings → Secrets**. See
[the data-access map](../knowledge-base/data-access-map.md).

**A tool with no connection.** Almost every tool can export to files (CSV, PDF, Word, Markdown,
HTML). Export it, then drop the files in with **Set up** on the **Memory** page. If you want the
tool connected for good, ask the agent: it can have one built for you (see
**Settings → Integrations → New integration → Make my own**).

## 4. Ask the agent to build and organize the knowledge base

Once your tools are connected or exported, tell the agent:

> Everything is connected. Please pull it all into the knowledge base and organize it.

The agent files a card for the import. The job reads every source on your own server and writes a
small wiki: one page per person, company, project, process, product and decision, linked to each
other and back to where each fact came from. Your original files are never changed. If the job
needs something only you can give (a key that is not saved yet, a question it should not guess),
it asks you in **Needs you**.

## 5. Check the result

Open **Memory** in the sidebar.

- **Graph** shows how the pages connect.
- **Notes** lists the pages, newest first. Open a few and check the facts.
- **Ask about your files** lets you ask a question and see which pages the answer came from.

Something wrong or missing? Tell the Operation Kit Dev agent ("the page on our pricing is out of
date, the new price list is in Drive") and it will fix or re-import it. A nightly cleanup keeps the
links tidy; see [Your knowledge base, explained](../knowledge-base/README.md).

## Next steps

- See worked examples of agents working in the tools you already use: email reply approvals, CRM
  upkeep and your own database. [Worked examples](./examples/README.md).
- Ask the Operation Kit Dev agent "What should I automate first?". With your business in the
  knowledge base it can suggest useful automations.
- Connect Claude, ChatGPT or another AI app to the same knowledge base:
  [Connect your AI](../CONNECT-YOUR-AGENT.md).
