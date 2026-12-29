# Skill files (`SKILL.md`) and the `skills:` list

> **Advanced, and optional.** You do not need a skill file to get work done: state the outcome on
> a card and the session works out how from the card, the repo's own docs and the knowledge base.
> A skill file is the escape hatch for a rare procedure that must be followed exactly. See
> [Skills, Tools & Agents](../wiki/Skills-Tools-Agents.md) for when to use one.

A **skill** is a written procedure in one file, `SKILL.md`, in its own folder. This page is the
reference for that file, and for how an agent lists the skills it uses.

**What this page is checked against.** The server code in this repository reads skill files in a
few places, and wraps a command-line tool called `okit` for creating and validating them. The
`okit` tool itself, and the script that draws the skill graph, are **not part of this repository**:
they live in the install's AI workspace folder, and a fresh install has neither. So this page
states only what the code and tests in this repository show. Rules that `okit` alone enforces are
marked "checked by `okit`".

## Where skill files live

```
skills/<slug>/SKILL.md              a skill
skills/<parent>/<child>/SKILL.md    a sub-skill of <parent>
```

- The `skills` folder sits inside the install's AI workspace folder.
- A skill is a **folder that holds a `SKILL.md`**. The folder name is the skill's slug. (The
  skills list on Bot setup shows every top-level folder in `skills/`; a folder inside one is listed
  as a sub-skill only when it holds a `SKILL.md`.)
- Skills nest **one level only**. A sub-skill is addressed by the compound slug `parent/child`.
  There is no `a/b/c`.
- Any other file in a skill's folder (a template, a checklist, a flat `.md` next to `SKILL.md`)
  belongs to that skill. It is not a skill of its own.

**Slug rule.** A slug is lowercase letters, digits and underscores, in groups joined by single
dashes: `weekly-report`, `pre_call`. No capitals, spaces or dots. A sub-skill's two parts each
follow the rule, and a sub-skill may not have the same name as its parent
(`parseSlug` in `app/server/src/routes/internal-operationkit.ts`).

## A complete example

`skills/weekly-client-report/SKILL.md`:

```markdown
---
name: weekly-client-report
description: Build the Friday client report from this week's finished cards. Use when a card asks for the weekly client report.
tools:
  - acme-crm
---

# Weekly client report

## Process
- List the cards that moved to done this week for the client.
- Write one line per card: what changed and why it matters to the client.
- End with what is planned for next week and any decision needed from the client.

## Done when
- The report fits on one page and every line links to its card.
```

The shipped examples follow the same shape: `examples/workspace/skills/draft-update/SKILL.md` and
`examples/workspace/skills/summarize-notes/SKILL.md`.

## What is in the file

The file starts with a block of settings between two `---` lines (the frontmatter). Everything
below it is the procedure, in plain Markdown.

| Field | What it is | What this repository does with it |
|---|---|---|
| `name` | The skill's own folder name. For a sub-skill it is the **child** name only (`pre-call`), never `parent/child`. | When a skill is created or validated through the server, the server sets `name` to the folder name itself before handing the file to `okit`. |
| `description` | One or two sentences: what the skill does and when to use it. | The skills list the server gives the Bot setup page carries it. The server reads it from a single line that starts with `description:`, so keep it on one line. A file with no `description` gets a blank. |
| `tools` | A list of Tool slugs the skill uses (each a `tools/<slug>/TOOL.md`). May be empty: `tools: []`. | The skill graph draws one skill → tool line per entry. |
| `parent` | On a sub-skill only: the parent skill's slug. | When a sub-skill is created or validated through the server, the server adds `parent` if the file does not have it. |
| `subskills` | On a parent only: the list of its children's names. | In the inventory the server serves, a parent lists every sub-skill the inventory holds under it, including one the parent's file forgot. |

Which fields are required, how long a `description` must be, and whether other fields are allowed
are **checked by `okit`**, not by this repository. The repository's tests show `okit` accepting a
skill with a sentence-length `description` and `tools: []`, and refusing a Tool whose
`description` is only a few characters long.

A skill file never holds a password or key. A Tool names the secret it needs; the value lives in
**Settings → Secrets**.

## How an agent lists its skills (`skills:`)

There are two kinds of agent file, and they differ here.

**Worker agents (`agents/<slug>.md`).** A worker agent declares its skills in its file's settings
under `skills:`, in two lists:

```yaml
skills:
  always:
    - weekly-client-report
  available:
    - marketing/pre-call
```

- `always`: skills the agent always loads.
- `available`: skills the agent may load when a task needs one.
- Each entry is a skill slug; a sub-skill is written `parent/child`.

The server does not read this list itself. The skill graph (Bot setup → **Skills (advanced)**)
gets it from the graph script in the AI workspace folder, which reads `skills:` from each agent
file and `tools:` from each `SKILL.md`. The server then shows, per agent, its `always` and
`available` skills, and marks a listed skill that has no `SKILL.md` on disk as missing
(`app/server/src/services/skill-graph.ts`, `board-layer.ts`). On an install without the graph
script, the graph is empty and says it is not set up; nothing fails.

The exact place and spelling of `skills:` in a worker agent file is **checked by `okit`** and the
graph script. This repository's code comments describe it as above; one of its tests shows `okit`
writing a new worker agent as a plain `agents/<slug>.md` plus a settings file next to it,
`agents/<slug>.meta.yaml`. If your install has `okit`, run `okit validate` after editing and trust
its answer over this page.

**Chat bots (`agents/<slug>/agent.md` or `agent.yaml`).** A bot file has **no `skills` field**.
The bot file reader knows a fixed list of fields (see [Agent files](agent-file-format.md)); on
import, `skills:` gets the warning `unknown field "skills" is ignored`. Put a bot's way of working
in its instructions instead.

## Limiting which skills a card may use

An admin can assign skills to a workspace or a project on Bot setup → **Assignments**. When that
workspace or project has skill assignments, a card session there is told the list and told not to
use any other skill. With no assignment there, nothing is limited. This is separate from the `skills:` list in an agent
file.

## Creating and checking a skill

On an install that has `okit` (in the AI workspace folder, or wherever `OKIT_BIN` points):

| What | Command | Same thing through the server (localhost only) |
|---|---|---|
| Create a skill | `okit new skill <slug>` (a sub-skill: `okit new skill <parent>/<child>`) | `POST /api/internal/operationkit/scaffold` with `{ "kind": "skill", "name": "<slug>", "frontmatter": {…}, "body": "…" }`. Needs the internal secret header. `dry_run: true` returns the file without writing it. An existing file is not overwritten unless `force: true` (`409`). A file that fails the check is not written (`422`). |
| Check a file before saving | `okit check --json --from-json -` (the file as JSON on standard input) | `POST /api/internal/operationkit/validate` with `{ "kind": "skill", "name": "<slug>", "frontmatter": {…}, "body": "…" }` → `{ "valid", "errors" }`. Writes nothing. |
| Check the files on disk | `okit validate` | (no server route) |
| List tools, skills and agents | `okit inventory` | `GET /api/internal/operationkit/registry`. A sub-skill is listed under `parent/child` with its `parent`; the parent lists it under `subskills`. |

The server holds no copy of `okit`'s rules: each route passes the request to the `okit` command
and returns its answer. On an install without `okit`, these routes answer with an error saying
the command was not found, and you write the file by hand.

## How use of a skill is counted

Bot setup → **Skills (advanced)** → **Usage** counts a skill as loaded when a session reads its
`SKILL.md` (a file read, or a shell command such as `cat` on that path) or calls it through a
skill tool. Editing or searching the file does not count. See [Skill usage](../wiki/Skill-Usage.md).

## Checked against

`app/server/src/routes/internal-operationkit.ts` and its test (slug rule, sub-skills, `name` and
`parent`, the three routes), `app/server/src/services/okit-cli.ts`,
`app/server/src/services/agent-roster.ts` (`buildSkillRoster`),
`app/server/src/services/skill-graph.ts` and `board-layer.ts` (`always` / `available`, `tools`,
missing skills), `app/server/src/lib/skill-load-match.ts`, `app/server/src/services/agent-file.ts`
(bot file fields), `app/server/src/services/prompt-builder.ts` (assignments) and the two example
skills. **Not checked:** the `okit` command and the graph script, which are outside this
repository.
