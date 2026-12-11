/**
 * Floo connector. `auth_path: 'api_key'`: Floo's remote MCP server
 * (Streamable HTTP) accepts a Floo API key as a bearer token, so the
 * paste-a-key flow works with no pre-registered OAuth app. `mcp_url` /
 * `mcp_server_url` also put Floo in the Settings → Integrations catalog
 * (docs/connectors/MCP-SERVERS.md), where an admin can add it as a
 * workspace MCP server and card sessions get its tools; that flow
 * detects the auth method from the server itself.
 * Docs: https://getfloo.com/docs/guides/mcp
 */
import { apiKeyConnector } from '../lib/api-key-connector.js'
import type { ConnectorDefinition } from '../types.js'

const floo: ConnectorDefinition = {
  ...apiKeyConnector({
    id: 'floo',
    name: 'Floo',
    order: 210,
    setup_guide: 'docs/connectors/guides/floo.md',
    description:
      'Lets agents build and run production web apps on Floo through its MCP server: hosting, Postgres, auth, scheduled jobs and storage.',
    products: [
      { id: 'apps', name: 'Apps', description: 'Deploy and run web apps, with logs, secrets and scheduled jobs.' },
      { id: 'postgres', name: 'Postgres', description: 'Managed Postgres databases for those apps.' },
    ],
    fields: [
      { key: 'api_key', label: 'Floo API key (FLOO_KEY)', where_to_get_it_url: 'https://getfloo.com/docs/guides/mcp' },
    ],
  }),
  mcp_url: 'https://api.getfloo.com/mcp',
  mcp_server_url: 'https://api.getfloo.com/mcp',
}

export default floo
