# Connect Floo

Floo connects with a Floo API key (`auth_path: 'api_key'`). Floo's remote MCP
server at `https://api.getfloo.com/mcp` (Streamable HTTP) accepts that key as a
bearer token, and its tools let agents build and run production web apps:
hosting, Postgres, auth, scheduled jobs and storage. See
<https://getfloo.com/docs/guides/mcp>.

## As a workspace MCP server (agents get the tools)

1. Get a Floo API key, following <https://getfloo.com/docs/guides/mcp>.
2. In Settings → Integrations → **New Integration** → **Browse integrations**,
   pick **Floo** and choose **Add as workspace MCP server**.
3. When asked for credentials, paste the API key as the bearer token (or
   complete the sign-in flow if one is offered instead).

Card sessions and chat bots in that workspace then get Floo's MCP tools. See
[`docs/connectors/MCP-SERVERS.md`](../MCP-SERVERS.md).

## As a personal connector

Paste the same API key into Settings → Connectors → Floo in this app.

See `app/server/src/connectors/defs/floo.ts`.
