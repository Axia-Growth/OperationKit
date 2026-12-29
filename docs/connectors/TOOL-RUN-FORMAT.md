# Tool `run:` format: making a Tool callable from a workflow

A **Tool** is one file, `tools/<slug>/TOOL.md`: a block of settings between two `---` lines
(the frontmatter), then notes for an agent to read. Most Tool files are documentation only.

A Tool becomes **callable from a workflow `tool` node** when its frontmatter also has a `run:`
block. This page is the reference for that block and the three other frontmatter keys the
workflow engine reads with it: `effect`, `idempotent` and `auth.secrets`.

It describes what `app/server/src/services/flow-okit-tools.ts` does today. The workflow side
(the `tool` node, effects, approvals) is in [Workflow file format](../api/WORKFLOW-FORMAT.md).
What a Tool file is for apart from workflows is in [Tools-layer wiring](TOOLS-LAYER-WIRING.md).

## A small example

`tools/acme-crm-leads/TOOL.md`:

```markdown
---
name: acme-crm-leads
description: List new leads from the Acme CRM.
effect: read
idempotent: true
auth:
  secrets:
    - env: ACME_API_KEY
run:
  type: http
  method: GET
  url: https://api.acme.example/v1/accounts/{account_id}/leads
  headers:
    Authorization: "Bearer ${ACME_API_KEY}"
  timeout_ms: 30000
---

# Acme CRM leads

Returns the leads created since a given time.
```

A workflow node calls it like this:

```json
{ "id": "fetch", "kind": "tool", "tool": "acme-crm-leads",
  "input": { "account_id": "a-42", "since": "2026-01-01" }, "next": "done" }
```

The server sends `GET https://api.acme.example/v1/accounts/a-42/leads?since=2026-01-01` with the
workspace's `ACME_API_KEY` in the `Authorization` header. The step's output is
`{ "status": 200, "body": ... }`, so a later step reads `{{ steps.fetch.output.body }}`.

## Where the server looks

- The Tools folder is `$OKIT_TOOLS_DIR` when that is set, otherwise the `tools` folder of the
  install's AI workspace folder.
- Each Tool is one folder directly inside it, holding `TOOL.md`. Folders whose name starts with
  `.` or `_` are skipped. The folder name is the Tool's slug: lowercase letters, digits and
  underscores, in groups joined by single dashes (`acme-crm-leads`).
- The server reads the folder when the workflow engine starts and again every 5 minutes, so a new
  or changed Tool appears without a restart. A Tool whose file is removed, or whose `run:` block
  stops being valid, stops being callable at the next read.
- A `TOOL.md` with no `run:` block is documentation only. That is not an error, and it is simply
  not callable from a workflow.
- A `TOOL.md` larger than 256 KB, or whose frontmatter is not valid YAML, is reported as invalid.
- If something else already registered a Tool under the same slug, the file is left out.

Invalid Tools and the reason for each are written to the server log when the engine starts.

## Frontmatter keys the workflow engine reads

| Key | Needed? | Rule |
|---|---|---|
| `name` | no | When present it must equal the folder name. |
| `description` | no | A string. The first 300 characters are shown in the Tool list. |
| `effect` | no | `read`, `write`, `send` or `spend`. **A Tool with no `effect` is treated as `send`.** |
| `idempotent` | no | Only the literal `true` counts. It tells the engine the service ignores a repeated call with the same idempotency key, so an interrupted `send` or `spend` call may be run again. Anything else, including the text `"true"`, means no. |
| `auth.secrets` | no | A list of `{ env: NAME }`. `NAME` is a secret **name**: a capital letter, then capitals, digits or underscores (at most 128 characters). Never a value. Other keys on an entry (such as `source` or `note`) are ignored here. |
| `run` | yes, to be callable | A mapping with `type: http` or `type: script`. See below. |

Other frontmatter keys are not read by the workflow engine.

## `run:` with `type: http`

| Key | Needed? | Rule |
|---|---|---|
| `type` | yes | `http` |
| `url` | yes | Must be `https://`. No user name or password in the URL. `{name}` placeholders are allowed in the path and query only, never in the host. |
| `method` | no | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`, in any letter case. Default `GET`. |
| `headers` | no | A mapping of header name to a single-line string. A name is letters, digits and dashes, at most 64 characters. `${NAME}` inside a value is replaced by that secret, and `NAME` must be listed in `auth.secrets`. |
| `timeout_ms` | no | A whole number from 1 to 600000 (10 minutes). Default 60000. |

How a call is built from the node's `input`:

1. Each `{name}` in the URL is replaced by `input.name`, URL-encoded. The value must be a string,
   number or true/false; if it is missing the step fails with `tool_input_invalid`.
2. The input keys that were **not** used in the URL are sent as the rest of the request:
   - `GET` and `DELETE`: as query parameters (an object or list value is sent as JSON text; a
     missing or `null` value is left out).
   - `POST`, `PUT` and `PATCH`: as a JSON body, with `Content-Type: application/json`. When the
     node's `input` is a list, the whole list is the body.
3. `Accept: application/json` is always sent. When the step has an idempotency key, it is sent as
   an `Idempotency-Key` header. A step has one unless its effect is `read` or the node says
   `"idempotency": "none"`; the key stays the same across retries of that step.
4. Redirects are not followed, so a credential never reaches a host the Tool file did not name.

What comes back:

- A status below 300 gives the step output `{ "status": <number>, "body": <value> }`. `body` is
  parsed JSON when the response says it is JSON, otherwise the text.
- A status of 300 or above fails the step with type `http_<status>`. `429` and `5xx` may be
  retried (if the node has `retry`); other statuses are not.
- No answer in time is `tool_timeout`; a failed connection is `tool_unreachable`. Both may be
  retried.
- A response over 1 MB fails with `tool_output_too_large`.
- A declared secret that is not set for the run's workspace fails with `tool_secret_missing`.

## `run:` with `type: script`

```yaml
effect: write
auth:
  secrets:
    - env: ACME_API_KEY
run:
  type: script
  command: run.mjs
  args: ["--json"]
  timeout_ms: 120000
```

| Key | Needed? | Rule |
|---|---|---|
| `type` | yes | `script` |
| `command` | yes | A path **inside the Tool's own folder** (not an absolute path, and not a link that leads outside). The file must exist and be executable. |
| `args` | no | A list of at most 32 fixed strings. They are passed as written; nothing from the workflow is inserted into them. |
| `timeout_ms` | no | As for `http`. |

How the script runs:

- It is started directly, without a shell, with the Tool's folder as its working folder.
- It receives one JSON object on standard input:
  `{ "input": <the node's input>, "context": { "run_id", "node_id", "workspace", "attempt", "idempotency_key" } }`.
- It must print JSON on standard output. That JSON is the step's output. Printing nothing gives
  `null`. Anything that is not JSON fails with `tool_output_invalid`; more than 1 MB fails with
  `tool_output_too_large`.
- Its environment is small on purpose: `PATH`, `LANG`, `TZ` (when the server has one), the
  secrets the Tool declared, and `CC_FLOW_RUN_ID`, `CC_FLOW_NODE_ID`, `CC_FLOW_WORKSPACE`,
  `CC_FLOW_ATTEMPT` and, when there is one, `CC_FLOW_IDEMPOTENCY_KEY`. It does not get the
  server's own environment.
- Exit code 0 is success. Any other exit fails the step with `tool_script_failed`
  (`tool_definition_rot` for 126 or 127, or when the file cannot be started). Exit codes 64 to 78
  are not retried, except 75, which is. 126 and 127 are not retried. Other codes may be retried.
- Running past the timeout is `tool_timeout`: the script is asked to stop, then stopped after 2
  seconds.

## Secrets

- A Tool file names secrets; it never holds one.
- At call time the server looks up only the declared names, in the run's workspace.
- Secret values (of 4 characters or more) are replaced with `[REDACTED]` in response text,
  script output and error text before anything is stored.

## Effects and safety checks

Before each call the Tool checks, in this order, and refuses without calling out:

1. **Workflows are switched off** on the install (`settings.flows_enabled` is not `1`):
   `flows_disabled`.
2. **The node declares less than the Tool.** A node may declare the Tool's effect or a more serious
   one (`read` < `write` < `send` < `spend`), never a less serious one: `tool_effect_mismatch`.
   A Tool with no `effect` counts as `send` here too.
3. **The Tool is not switched on for the run's workspace**: `tool_disabled`. A new Tool runs
   nowhere until an owner or admin, signed in to the web app, switches it on for a workspace
   (Jobs → Workflows → Tools, or `PUT /api/flows/tools/<slug>/enabled` with
   `{ "workspace": "...", "enabled": true }`). `GET /api/flows/tools?workspace=...` lists the
   Tools and whether each is on.

Approval of `send` and `spend` steps, and what happens when a call is cut off mid-way, are the
engine's job, not the Tool's: see
[Approvals](../api/WORKFLOW-FORMAT.md#approvals-for-steps-that-send-or-spend). The engine reads
the Tool's `effect` and `idempotent` for both.

## Checked against

`app/server/src/services/flow-okit-tools.ts` (`parseOkitTool`, `loadOkitTools`, `runHttp`,
`runScript`, `createOkitFlowTool`, `registerOkitFlowTools`), `app/server/src/services/flow-engine.ts`
(`effectOf`, `retrySafe`, the idempotency key) and `app/server/src/routes/flows.ts` (the two
`/tools` routes). The draft design does not describe this format, so there is nothing to compare.
