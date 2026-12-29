# Model Portability

What transfers when you swap models: skills (`skills/<slug>/SKILL.md`), agents (`agents/<slug>.md`), the knowledge base (your vault + per-workspace context files), and workspace/objective state (database-backed, model-independent). None of this is stored in or dependent on a specific model provider's infrastructure — it's plain markdown plus a database you control.

## Supported today (code-verified)

| Engine | How it's wired | Where |
| --- | --- | --- |
| **Claude** (Anthropic) | Native engine, the default | `app/server/src/services/model-registry.ts` — `engine: 'claude'` is the fallback mapping; a model row with no recognized engine resolves to Claude |
| **Codex / OpenAI** | Native engine | `model-registry.ts` maps `engine: 'codex'`; a heuristic (`/^(gpt-\|o\d)/i`) routes OpenAI-style model ids to the Codex engine when no explicit mapping exists |
| **Grok (xAI)** | Native engine | `model-registry.ts` maps `engine: 'grok'`; a heuristic (`/^grok/i`) routes Grok-style ids the same way |
| **Gemini 4 Neon (Google)** | Native engine on a Google AI subscription seat | `engine: 'antigravity'`, run by Google's `agy` CLI; no API key and no LiteLLM. See [Gemini 4 Neon on a Google AI subscription](./Gemini-4-Neon-Google-AI-Seats) |
| **Any OpenAI-compatible endpoint** (local Ollama, vLLM, LM Studio, OpenRouter, a LiteLLM proxy, a hosted open-source model) | **Bot chats only** | `services/agent-chat/providers.ts`, provider `openai-compatible`: `AGENT_CHAT_OPENAI_COMPAT_BASE_URL` (+ optional `AGENT_CHAT_OPENAI_COMPAT_API_KEY`) and a `model:` on the bot |

**Cards cannot run on an open-source or local model today.** Card sessions run in the Claude, Codex, Grok or `agy` CLIs on a signed-in seat; there is no custom endpoint for card work. A custom endpoint key saved under Settings → Models → API key providers only lists that endpoint's models (`model-refresh.ts`); it does not make them runnable. The app server does not route any card or chat work through LiteLLM, and the self-hosted install (`install/docker-compose.yml`) has no LiteLLM service. Small background jobs (session-end summaries, `session-intel-summary.ts`) try a local Ollama model first (`OLLAMA_URL`); KB search embeds with a local model by default.

**External chat agents driving the board via API key.** Claude Projects, Grok custom bots, ChatGPT custom GPTs, or any HTTP-capable assistant can act as a project-management layer on top of OperationKit through a portable prompt and a minted API key (`cc_live_` prefix). This is a specific, secondary feature built on top of the model-portability layer, not the category claim itself — see [External Agents](./External-Agents) for details.

## Not shipped yet

- Cards on an open-source / local model (a custom OpenAI-compatible endpoint for card sessions).
- A chat bot choosing a different model per card it files (its cards always take the bot's own model, `cardModelForBot`).
- Setting the bot-chat custom endpoint on a page instead of server settings.

## How to switch

1. Switch a model on in Settings → Models (admin). Only switched-on models can be picked for a card.
2. Pick the model on a card, give a bot its own model (Agents → bot → Settings → Model and tools; its cards follow it when that model is switched on), or set the Default / Planner model.
3. For bot chats on an open-source or local model, set the custom endpoint above and give the bot that model name.

Saving tokens: leave the model empty on small tasks and bug fixes (they run on the cheaper everyday model), keep the strongest model for features, planning and pull requests, and give simple bots a cheaper model. Full guide: `docs/product/08-model-portability.md`.

Nothing about your skills, agents, knowledge base, or objective history changes when you do this — that's the whole point. See [Why Own Your AI Infrastructure](./Why-Own-Your-AI-Infrastructure) for why that separation is the product's actual thesis.
