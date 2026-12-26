# Build on Operation Kit: start here

One starting page for anyone who builds on an Operation Kit install by hand: a person, or an
outside AI agent working for one. It links to the page that documents each building block. It adds
no rules of its own; the linked pages are the reference.

You do not need any of this to get work done. The everyday loop is: state the outcome on a card,
approve the plan, and the install does the rest. For that, start with
[Teach Operation Kit your business](product/teach-your-business.md).

An outside AI agent connects first, then builds: see
[Connect your AI to Operation Kit](CONNECT-YOUR-AGENT.md) and the [API reference](api/README.md).

## The seven building blocks

| Topic | Page | What you find there |
|---|---|---|
| Agents | [Agent files: one file per agent](agents/agent-file-format.md) | The agent file format: where files live, the front matter fields, and how to import and export an agent. |
| Workflows | [Goal-defined workflows](wiki/Goal-Defined-Workflows.md) | How a workflow goes from a goal and a "done when" to a tested, running workflow, and which steps need your approval. |
| Skills | [Skills, Tools & Agents](wiki/Skills-Tools-Agents.md) | What a skill file (`skills/<slug>/SKILL.md`) is, when to use one, and why most installs need none. |
| Tools | [Tool names](agents/agent-file-format.md#tool-names) | The tool names an agent file may list under `tools:` and what each one allows. |
| Secrets | [Asking for a credential in chat: `request_secret`](wiki/Request-Secret.md) | How a bot or card worker asks for a credential without seeing the value, who can save it, and how it is used afterwards. |
| Permissions | [Agent keys: one named, scoped key per bot](api/README.md#agent-keys--one-named-scoped-key-per-bot) | The scopes an agent key can hold and what each scope allows. |
| Roles | [Workspaces & Multi-tenancy / RBAC](wiki/Workspaces-and-Multi-tenancy.md#what-role-gates) | The `member` and `admin` roles and what each one can do. |

## More on each topic

**Agents**

- [Agent builder](wiki/Agent-Builder.md): create and edit an agent from a form instead of a file.
- [Sharing agents between installs](agents/marketplace.md): how an agent template file is copied from one install to another.
- [Bot workspace access](wiki/Bot-Workspace-Access.md): which workspaces a bot may read, write and be woken in.

**Workflows**

- [Workflows (okflow/1) in the API reference](api/README.md#workflows-okflow1): the HTTP endpoints for creating, testing and running a workflow.
- [Workflows design doc](design/WORKFLOWS.md): the design of the workflow engine, including the definition format.

**Skills**

- [Skill usage](wiki/Skill-Usage.md): the admin view of which skills get used and which get ignored.

**Tools**

- [MCP Connector & Tools](wiki/MCP-Connector-and-Tools.md): the tools Operation Kit exposes to an outside agent over MCP.
- [MCP servers](connectors/MCP-SERVERS.md): connecting a remote MCP server to a workspace so its sessions and bots get its tools.
- [Wiring a catalog connector into the Tools layer](connectors/TOOLS-LAYER-WIRING.md): writing a Tool definition for an existing connector.

**Secrets**

- [Secrets in agent files](agents/agent-file-format.md#secrets): an agent file names a secret and never holds its value.
- [Secrets: use without reveal](api/README.md#secrets-use-without-reveal-obj-715532): the secrets broker, which lets a caller use a named secret without seeing it.
- [Connector credential broker](wiki/Connector-Credential-Broker.md): how GitHub and Google credentials stay on the host and out of agent sessions.

**Permissions**

- [Make an agent key](CONNECT-YOUR-AGENT.md#step-1-make-an-agent-key): the same scopes in plain words, with the boxes to tick in Settings.
- [External agents driving the board](wiki/External-Agents.md): what an outside agent holding an API key can and cannot do.

**Roles**

- [Security controls and hardening](security.md): the full security reference, including the advice to give people the narrowest role that works.

## For AI agents

The repository root has two short discovery files that point here: `AGENTS.md` and `llms.txt`.
