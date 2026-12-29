# Workflow file format (`okflow/1`)

A **workflow** is one JSON document: a goal, a way to check the goal was met, and a list of typed
steps ("nodes"). The server validates it and runs it without an agent session per run.

This page is the reference for that document. It describes what the validator in
`app/shared/flow/` accepts today. How to create, test and publish a workflow over the API is in
[the API reference](README.md#workflows-okflow1). Why the format looks like this is in the draft
design, [docs/design/WORKFLOWS.md](../design/WORKFLOWS.md); where the draft and the code differ,
this page follows the code (see [Differences from the draft design](#differences-from-the-draft-design)).

- The document is **JSON**, not YAML.
- One function checks it: `validateFlow()` in `app/shared/flow/validate.ts`. The API, the MCP
  tools, the builder and the engine all call that one function.
- You can check a document without saving it: `POST /api/flows/validate` (MCP: `validate_workflow`).
- An **error** blocks the document. A **warning** does not.
- A field the format does not know is a warning (`UNKNOWN_FIELD`), not an error. It is ignored.
- Workflows run only while the install has them switched on (`settings.flows_enabled = '1'`;
  the default is off). Validation works either way.

## A complete example

Every weekday at 08:00 this workflow reads yesterday's leads, writes a short summary, asks the
owner to approve it, and posts it. `acme-crm-leads` and `acme-chat-post` are Tools; see
[Tool `run:` format](../connectors/TOOL-RUN-FORMAT.md) for how a Tool becomes callable.

```json
{
  "apiVersion": "okflow/1",
  "id": "daily-lead-summary",
  "name": "Daily lead summary",
  "description": "Every weekday morning, summarise yesterday's new leads and post the summary after the owner approves it.",
  "workspace": "acme",
  "version": 1,
  "goal": {
    "statement": "The team gets one short summary of yesterday's new leads.",
    "end_condition": {
      "assert": [
        { "expr": "steps.post.output.status == 200", "why": "the summary was posted" }
      ]
    }
  },
  "budget": { "run_usd": 0.25 },
  "fixtures": [
    { "name": "normal day", "payload": {} }
  ],
  "nodes": [
    { "id": "start", "kind": "trigger", "on": "schedule", "schedule": { "cron": "0 8 * * 1-5" }, "next": "fetch" },
    { "id": "fetch", "kind": "tool", "tool": "acme-crm-leads", "effect": "read",
      "input": { "since": "{{ date_add(now(), -1, 'day') }}" },
      "retry": { "max": 3, "backoff": "exponential", "delay_ms": 2000 },
      "mock": { "output": { "status": 200, "body": { "leads": [ { "name": "Dana", "note": "asked for pricing" } ] } } },
      "next": "summarise" },
    { "id": "summarise", "kind": "llm", "budget_usd": 0.05,
      "prompt": "Write a three-line summary of these leads: {{ steps.fetch.output.body.leads }}",
      "output_schema": { "type": "object", "properties": { "text": { "type": "string", "minLength": 1 } }, "required": ["text"] },
      "next": "has_text" },
    { "id": "has_text", "kind": "check",
      "assert": [ { "expr": "len(steps.summarise.output.text) > 0", "why": "the summary is not empty" } ],
      "on_fail": "fail", "next": "approve" },
    { "id": "approve", "kind": "wait",
      "approval": { "from": "owner", "prompt": "Post this summary? {{ steps.summarise.output.text }}" },
      "next": "post" },
    { "id": "post", "kind": "tool", "tool": "acme-chat-post", "effect": "send",
      "input": { "channel": "leads", "text": "{{ steps.summarise.output.text }}" },
      "mock": { "output": { "status": 200, "body": { "ok": true } } },
      "next": "done" },
    { "id": "done", "kind": "end", "output": "{{ steps.summarise.output.text }}" }
  ]
}
```

This document passes `validateFlow()` with no errors and no warnings. `post` sends something, and
the approval step `approve` is always before it, so it needs no separate owner approval at publish.

## Top-level fields

| Field | Needed? | Rule |
|---|---|---|
| `apiVersion` | yes | Must be the string `okflow/1`. Anything else is `UNSUPPORTED_API_VERSION`. |
| `id` | yes | Lowercase letters, digits and dashes, starting with a letter or digit, 1 to 64 characters (`^[a-z0-9][a-z0-9-]{0,63}$`). |
| `name` | yes | A non-empty string. |
| `version` | yes | A whole number, 1 or more. When you draft through `POST /api/flows/:id/versions`, a missing `version` is filled in with the next number. |
| `goal` | yes | See [Goal](#goal). Missing is `GOAL_MISSING`. |
| `nodes` | yes | A non-empty list of nodes. See [Nodes](#nodes). |
| `description` | no | A string. |
| `workspace` | no | A string: the workspace the workflow belongs to. |
| `budget` | no | An object with any of `run_usd`, `repair_usd`, `repairs_per_day`. Each is a number, 0 or more. |
| `fixtures` | no | 1 to 10 test inputs: `[{ "name": "...", "payload": { } }]`. Names are non-empty and unique; `payload`, when given, is a JSON object. A self-test runs once per fixture. With no `fixtures`, a self-test runs once with an empty payload. |
| `approvals` | no | See [Approvals](#approvals-for-steps-that-send-or-spend). You normally never write this yourself. |

## Goal

```json
"goal": {
  "statement": "The team gets one short summary of yesterday's new leads.",
  "end_condition": {
    "assert": [ { "expr": "steps.post.output.status == 200", "why": "the summary was posted" } ],
    "judge": { "rubric": "The summary names every lead.", "on": "steps.summarise.output.text", "budget_usd": 0.05 }
  }
}
```

| Field | Needed? | Rule |
|---|---|---|
| `statement` | yes | A non-empty string: the goal in plain words. |
| `end_condition.assert` | yes | At least one `{ "expr", "why"? }`. `expr` is an [expression](#expressions) that must be true for the run to count as having met its goal. With none, the error is `GOAL_NO_DETERMINISTIC_ASSERT`. |
| `end_condition.judge` | no | `{ "rubric", "on", "budget_usd"? }`: a model reads the value of `on` (an expression) against `rubric`. `rubric` and `on` are non-empty strings; `budget_usd` is a number, 0 or more. A judge is never enough by itself: at least one `assert` is still required. |

A goal expression may refer to any node in the workflow. It may not use `item` (there is no loop
around the goal).

Once a person has given or confirmed the end condition, an agent's draft may not change it. Two
end conditions count as the same when they have the same set of `expr` texts (spacing ignored) and
the same judge `rubric`, `on` and `budget_usd`; rewording a `why` is not a change
(`app/shared/flow/end-condition.ts`).

## Nodes

### Fields every node may carry

| Field | Needed? | Rule |
|---|---|---|
| `id` | yes | Lowercase letter first, then lowercase letters, digits or underscores, at most 41 characters (`^[a-z][a-z0-9_]{0,40}$`). Unique in the workflow. |
| `kind` | yes | One of the ten kinds below. |
| `label` | no | A string shown on the diagram. |
| `next` | see below | The id of the node that runs after this one. |
| `retry` | no | `{ "max", "backoff", "delay_ms" }`: `max` and `delay_ms` are whole numbers, 0 or more; `backoff` is `fixed` or `exponential`. All three are required when `retry` is present. |
| `timeout_ms` | no | A whole number above 0. |
| `idempotency` | no | `auto` or `none`. With `none`, the engine sends no idempotency key, and a `send` or `spend` step that was cut off mid-call is never re-run automatically. |
| `effect` | no | `read`, `write`, `send` or `spend`. Only on `trigger`, `tool`, `mcp`, `llm` and `agent` nodes; on any other kind it is `EFFECT_NOT_APPLICABLE`. See [Effects](#effects). |
| `mock` | no | An object with `output` or `error`: the stand-in result a self-test uses instead of calling out. It is never scanned for references. |

### The ten kinds

| Kind | What it does | Its own fields |
|---|---|---|
| `trigger` | How a run starts. | `on` (required): `schedule`, `webhook`, `manual`, `board` or `event`. `schedule`: `{ "cron": "..." }`, required when `on` is `schedule`. `event`: an event name, required when `on` is `event`. |
| `tool` | Calls a Tool from the Tools folder. | `tool` (required): the Tool's slug. `input`: an object. |
| `mcp` | Calls a tool on a connector's MCP server. | `connector` (required): the connector id. `tool` (required): the tool name. `arguments`: an object. |
| `llm` | One bounded model call with a typed answer. | `prompt` (required). `output_schema` (required): a JSON Schema object. `model`. `max_iterations`: a whole number from 1 to 8 (default 1; above 8 is `LLM_MAX_ITERATIONS_EXCEEDED`). `tools`: a list of Tool slugs the model may call, read-only Tools only. `budget_usd`: a number, 0 or more. |
| `agent` | Hands a sub-goal to a full agent session and waits for it. | `brief` (required). `agent`: an agent name. `budget_usd`: a number, 0 or more. |
| `branch` | If / else on data. | `cases` (required): a non-empty list of `{ "when": <expression>, "then": [node ids] }`. `default`: one node id or a list of node ids. |
| `loop` | Runs a block once per item of a list. | `over` (required): an expression that gives a list. `as` (required): the loop variable name: a lowercase letter first, then lowercase letters, digits or underscores. `body` (required): a non-empty list of node ids. `max_items` (required): a whole number, 1 or more; without it the error is `LOOP_MAX_ITEMS_MISSING`. `concurrency`: 1 to 4 (default 1, one at a time; above 4 is `LOOP_CONCURRENCY_EXCEEDED`). |
| `wait` | Pauses the run. | **Exactly one** of: `for` (a duration: `30s`, `15m`, `2h`, `1d`, `500ms`, or ISO-8601 such as `PT15M`), `until` (a timestamp or expression), `event` (an event name), `approval` (`{ "from", "prompt" }`, both non-empty strings). None or more than one is `WAIT_MODE_INVALID`. |
| `check` | Asserts conditions mid-run. | `assert` (required): a non-empty list of `{ "expr", "why"? }`. `on_fail`: `fail`, `repair` or `continue`. |
| `end` | Ends the run and names its output. | `output`: any value. An `end` node must not have `next`. |

`trigger.schedule` may also carry a `timezone` string; the validator does not check it.

### How nodes connect

- There is **exactly one** `trigger`, it is the **first** entry in `nodes`, it has a `next`, and
  nothing points back to it.
- The main path is a chain: each node's `next` names the node after it.
- `branch` and `loop` own **blocks**: `cases[].then`, `default` and `body` are ordered lists of
  node ids that run in sequence. A node inside a block has **no `next`**
  (`BLOCK_NODE_HAS_NEXT`). When the block finishes, the run continues at the owner's `next`.
- Each node sits in exactly one place. Listing a node twice is `MULTIPLE_INCOMING`. A node the
  trigger cannot reach is `UNREACHABLE_NODE`. A `next` or block member that names no node is
  `DANGLING_EDGE`.
- There are no cycles. Repeating work is what `loop` is for; any other way back to a node already
  on the path is `CYCLE`.
- A workflow with no `end` node is allowed, with a warning (`NO_END_NODE`): the run output is empty.

## Expressions

Data moves between steps through references inside `{{ }}`:

| Reference | Meaning |
|---|---|
| `trigger.<path>` | What started the run, for example `trigger.payload.id`. |
| `steps.<node id>.output.<path>` | A step's result. After `steps.<node id>` the next part must be `output`, `input`, `status` or `error`. |
| `item.<as>.<path>` | Inside a loop body: the current item, under the loop's `as` name. With `"as": "lead"`, write `{{ item.lead.email }}`. |

A list index is written `[0]`. Anything that starts with another name is `UNKNOWN_REFERENCE_ROOT`.

**`secrets.` is always rejected** (`SECRET_REFERENCE`), anywhere in the document. A workflow never
holds a credential; a Tool resolves its own by name.

Templates (`{{ ... }}` inside a longer string) are read in these fields: `input`, `arguments`,
`prompt`, `brief`, `output`, `for`, `until`, `event` and `approval`. These fields are a whole
expression and may be written bare or wrapped in one `{{ }}`: `branch.cases[].when`, `loop.over`,
`assert[].expr` and `judge.on`.

What an expression may contain:

- numbers, strings in single or double quotes, `true`, `false`, `null`;
- comparisons `==`, `!=`, `<`, `<=`, `>`, `>=` (one per comparison, no chaining);
- `&&`, `||`, `!`, a leading `-`, and round brackets;
- six functions and no others: `len(x)`, `now()`, `date_add(a, b, c)`, `lower(x)`, `join(list)` or
  `join(list, separator)`, `default(a, b)`.

There is no arithmetic and no other code. An unknown function is `EXPR_UNKNOWN_FUNCTION`; the
wrong number of arguments is `EXPR_ARITY`; anything else malformed is `EXPR_SYNTAX`.

**A step can only read steps that ran before it.** `steps.X` is visible to node N when a path runs
from X to N; otherwise the error is `REFERENCE_NOT_UPSTREAM`. Two details:

- The steps inside an earlier branch count as visible although that branch may not have run. Wrap
  such a reference in `default(a, b)`.
- After a loop, only the loop's own output (`steps.<loop id>.output`) is visible, not its body's
  steps: those exist once per item.

## Effects

Every step that reaches outside has an effect class, from least to most serious: `read`, `write`,
`send`, `spend`.

| Kind | Effect when you declare none |
|---|---|
| `trigger`, `llm`, `agent` | `read` |
| `tool` | the Tool's own `effect`; a Tool that declares none counts as `send` |
| `mcp` | `send` |

A declared `effect` is used as written, with two limits:

- When the validator can look the Tool or connector up and it is more serious than what the node
  declares, the node is refused (`EFFECT_UNDERSTATED`).
- At run time a Tool refuses a node that declares less than the Tool's own effect
  (`tool_effect_mismatch`).

An `llm` node's `tools` list may only name `read` Tools (`LLM_TOOL_NOT_READ_ONLY`).

Every `write`, `send` or `spend` node needs a `mock` before the workflow can be published. This is
checked at publish (`nodes_missing_mocks` in the publish state), not by `validateFlow()`.

## Approvals for steps that send or spend

A `send` or `spend` node is allowed only when one of these is true:

1. An approval `wait` node is before it on **every** path from the trigger. An approval inside
   one arm of a branch does not cover what comes after the branch, unless every arm, including a
   `default`, has one.
2. The owner approved that node for **this exact version**.

Otherwise the issue is `UNAPPROVED_EFFECT`. It is a warning while you draft or call
`POST /api/flows/validate`, and an error when a live run starts.

The owner's approval is recorded by the server when the owner publishes in the web app. The
document may carry an `approvals` block (`{ "version", "nodes", "by", "at" }`, with `by` written
`user:<id>`), and `validateFlow()` checks its shape, but the engine and the publish step do not
trust a block typed into a document: they use the server's own record for that version. An
approval for another version does not carry over (`APPROVAL_VERSION_MISMATCH`, a warning).

## Error codes

Each issue is `{ code, severity, message, path, node_id? }`. `path` points into the document, for
example `nodes[3].max_items`.

| Group | Codes |
|---|---|
| Document | `INVALID_DOCUMENT`, `UNSUPPORTED_API_VERSION`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_FIELD` (warning) |
| Nodes | `INVALID_NODE_ID`, `UNKNOWN_NODE_KIND`, `DUPLICATE_NODE_ID`, `LOOP_MAX_ITEMS_MISSING`, `LOOP_CONCURRENCY_EXCEEDED`, `LLM_MAX_ITERATIONS_EXCEEDED`, `WAIT_MODE_INVALID`, `EFFECT_NOT_APPLICABLE` |
| Graph | `NO_TRIGGER`, `MULTIPLE_TRIGGERS`, `TRIGGER_NOT_FIRST`, `TRIGGER_HAS_INCOMING`, `DANGLING_EDGE`, `CYCLE`, `UNREACHABLE_NODE`, `MULTIPLE_INCOMING`, `BLOCK_NODE_HAS_NEXT`, `END_HAS_NEXT`, `NO_END_NODE` (warning) |
| Expressions | `EXPR_SYNTAX`, `EXPR_UNKNOWN_FUNCTION`, `EXPR_ARITY`, `SECRET_REFERENCE`, `DANGLING_REFERENCE`, `REFERENCE_NOT_UPSTREAM`, `REFERENCE_INVALID_PATH`, `UNKNOWN_REFERENCE_ROOT`, `ITEM_OUTSIDE_LOOP`, `UNKNOWN_LOOP_VARIABLE` |
| Goal | `GOAL_MISSING`, `GOAL_NO_DETERMINISTIC_ASSERT` |
| Approvals | `UNAPPROVED_EFFECT` (warning on a draft), `APPROVAL_VERSION_MISMATCH` (warning), `APPROVAL_UNKNOWN_NODE`, `APPROVAL_INVALID_APPROVER` |
| Lookups | `UNKNOWN_TOOL`, `UNKNOWN_CONNECTOR`, `CONNECTOR_DISABLED`, `UNKNOWN_CONNECTOR_TOOL`, `EFFECT_UNDERSTATED`, `LLM_TOOL_NOT_READ_ONLY` |

The "Lookups" group needs a list of the install's Tools and connectors. `validateFlow()` only runs
those checks when its caller passes one in; without it they are skipped.

## Differences from the draft design

[docs/design/WORKFLOWS.md](../design/WORKFLOWS.md) is a draft written before the code. The code
differs from its §3 in these places, and this page follows the code:

| Draft design | Code today |
|---|---|
| The `agent` node has a `timeout` field (§3.2). | There is no `timeout` field. Use the common `timeout_ms`. `timeout` is an unknown field (warning, ignored). |
| `{{ item.z }}` reads the current loop item (§3.2). | The loop's `as` name is required: `{{ item.<as>.z }}`, as in the draft's own §3.5 example. |
| Every reference must resolve to an upstream node (§3.4). | True for nodes. The goal's `assert` and `judge.on` may refer to any node. |
| No `fixtures` field in §3. | Top-level `fixtures` (1 to 10) exists, for self-tests. |
| The owner's approval is the `approvals` block in the document (§3.4, §3.5). | The block is validated, but the engine and the publish step use the server's own record and ignore a block typed into a document. The record also carries `sha256` and `self_test_id`. |
| An `agent` node's effect "inherits card rules" (§3.2). | With no declared `effect`, an `agent` node is `read`. |
| An `mcp` node's default effect comes from the connector tool's `readOnlyHint` (§3.2). | The validator uses that hint only when its caller passes a connector list. With no declared `effect`, the engine treats every `mcp` node as `send`. |
| Rule violations are errors (§3.4). | A few are warnings: an unknown field, no `end` node, an approvals block for another version, and an unapproved send or spend step on a draft. |
| Not described. | `description` (top level), `trigger.event`, `trigger.schedule.timezone`, and the duration forms a `wait.for` accepts. |

## Checked against

`app/shared/flow/types.ts`, `validate.ts`, `expr.ts`, `analyze.ts`, `self-test.ts`,
`end-condition.ts` and `README.md`; `app/server/src/routes/flows.ts` (validate, draft and publish
state); `app/server/src/services/flow-engine.ts` (default effects, idempotency keys).
