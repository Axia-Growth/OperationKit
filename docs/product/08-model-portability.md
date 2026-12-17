# Models: choosing one per job, saving tokens, and open-source models

Your skills, agents, knowledge base and board are plain files and a database you
own. None of it is tied to one AI company. The model is a choice you make per card
and per agent, and you can change it later without losing anything.

This page answers three questions:

1. Which AI models can Operation Kit use today?
2. How do I pick a model per agent and per kind of task?
3. How do I save tokens (and money) by using cheaper models for simple work?

## Which models work today

There are two places a model is used, and they support different things.

**Cards (the work on the board).** A card runs inside a coding tool on one of your
signed-in accounts ("seats", see Settings → Models):

| Provider | How it connects |
| --- | --- |
| Claude (Anthropic) | A signed-in Claude account. The default. |
| OpenAI (GPT, Codex) | A signed-in ChatGPT / Codex account |
| Grok (xAI) | A signed-in Grok account |
| Gemini 4 Neon (Google) | A Google AI Pro / Ultra subscription signed in at Settings → Models. No API key. |

**Bot chats (the Agents page).** A bot's own replies can use a signed-in Claude or Google AI account, an Anthropic, OpenAI or xAI API key, or:

| Provider | How it connects |
| --- | --- |
| Any OpenAI-compatible endpoint | A local model server (Ollama, vLLM, LM Studio and others all offer this), OpenRouter, a LiteLLM proxy, or a hosted open-source model. Set `AGENT_CHAT_OPENAI_COMPAT_BASE_URL` (and `AGENT_CHAT_OPENAI_COMPAT_API_KEY` if the endpoint needs one), then give the bot that model's name in **Model and tools**. |

### Open-source and local models: the honest picture

- **Bot chats can run on an open-source or local model today**, through the custom
  endpoint above. You can save those two settings in **Settings → Secrets** as
  shared secrets; the server reads them when it starts, so restart the server once
  after saving them.
- **Cards cannot run on an open-source or local model yet.** Card work runs inside
  the Claude, Codex, Grok or Gemini coding tools, and there is no way to point a
  card at your own model server. This is a known gap (see "What is missing" below).
- **Settings → Models → API key providers** lets you save a key for a custom
  OpenAI-compatible endpoint, and Operation Kit will list the models it offers. That
  list is for information only today: a card cannot run on those models.
- **Small background jobs** (the short summary written when a card session ends)
  try a local Ollama model first when one is reachable (`OLLAMA_URL`, `OLLAMA_MODEL`),
  and fall back to Claude.
- **Knowledge-base search** runs on a small local model by default, so it costs no
  tokens at all.

An older version of this page described "LiteLLM model groups" (for example a
`code` group that tried a local Ollama model first). Operation Kit itself does not
send card or chat work through LiteLLM, and the self-hosted install does not include
it. If you run a LiteLLM proxy yourself, you can still use it from bot chats as the
custom endpoint above.

## Picking a model per agent

Each bot has its own model:

1. Open **Agents**, pick the bot, open **⋯ → Settings → Model and tools**.
2. Pick the provider and the model. For a custom endpoint, choose the custom model
   option and type the model's name.
3. Save.

That model answers the bot's chats. The cards the bot files (from chat, or on its
scheduled wake-ups) run on the same model **when that model is switched on in
Settings → Models**. If it is not (for example a model only the custom endpoint
has), the card uses the board's usual choice instead.

You can also set it in the agent file with `model:` (and `provider:`); see
[the agent file format](../agents/agent-file-format.md).

## Picking a model per kind of task

There are three ways, from simplest to most hands-on:

1. **Let the board choose (no model set).** Everyday task and bug cards that do not
   open a pull request run on the cheaper everyday model (Sonnet 5 when it is
   switched on). Projects, cards that open a pull request, and cards that hand work
   out to other cards run on the Default model. The AI reviewer runs on the everyday
   model too. Planning uses the Planner model if you set one.
2. **One bot per kind of task.** Give a "quick research" bot a cheap model and a
   "build features" bot a strong one. Each bot's cards follow its own model, so
   sending a job to the right bot picks the model for you.
3. **Pick the model on the card.** The model field on a card always wins (as long
   as that model is switched on). An outside agent using the API or the MCP
   connector can set it too: `create_objective` and `update_objective` take a
   `model`, and `GET /api/models` lists what is switched on.

A chat bot cannot yet pick a different model for each card it files: its cards
always use the bot's own model. If you want "bug fixes on Sonnet, new features on
Opus" from one bot, today you either split it into two bots or change the model on
the card.

## Saving tokens

- **Use the cheaper everyday model for simple work.** Leave the model empty on
  small tasks and bug fixes, and the board already does this for you.
- **Keep the strongest model for the hard parts**: big features, planning, and
  anything that opens a pull request.
- **Give simple bots a simple model.** A bot that answers questions from your
  knowledge base or drafts short messages rarely needs the top model.
- **Use a local model for bot chats** where quality allows; it costs no tokens.
- **Spread work across accounts.** Add more than one account per provider in
  Settings → Models so a card moves to another account instead of stopping when
  one hits its limit.
- **Set limits.** Give cards a time limit and a cost ceiling so a stuck card does
  not keep spending.

## What is missing (known gaps)

- Cards cannot run on an open-source or local model (no custom endpoint for card
  work).
- A chat bot cannot choose a model per card it files.
- The custom endpoint for bot chats is set with server settings, not on a page.

These are listed as follow-up product work.

## What stays the same when you switch models

- Skills (`skills/<slug>/SKILL.md`)
- Agents (`agents/<slug>.md`)
- The knowledge base
- Workspaces, cards and their history

## Outside agents driving the board

Any assistant that can make web requests (a Claude Project, a ChatGPT custom GPT, a
Grok bot) can manage the board with an API key and the prompt in
[docs/api/AGENT-PROMPT.md](../api/AGENT-PROMPT.md). The assistant that manages the
board and the model that does the work on a card are separate choices.
