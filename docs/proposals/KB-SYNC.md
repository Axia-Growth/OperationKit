# Universal import & sync proposal: one pipeline from every source of truth (obj TBD)

**For:** Operator · **Status:** **draft** (for review) · **Owner:** TBD
**Short version:** today the knowledge base learns from files a person uploads and from chat/call
exports, and its access to live systems (Notion, Linear, GitHub, MCP servers…) is read-only and
transient — an agent reads Notion during a conversation and the result is discarded. This proposal
adds the missing half: a **universal import and sync subsystem** with one adapter contract, one
ledger, one deterministic transformation pipeline and one reconciliation engine, so content from
any platform becomes cited markdown in the knowledge base **and stays measurably joined to the
system it came from**. "United" is not a promise that the copy is always identical — it is a
*checkable* claim: every synced object carries a source revision and two content hashes, and a
read-only verifier re-derives in-sync / drifted / human-edited from the files alone, without
trusting the database. Drift is **reported through the existing flag → curator path, never silently
overwritten**, which is the only way a curated wiki and a live source system can both be true.

---

## 1. The problem and the promise

A business's knowledge lives in Notion, Google Drive, Confluence, Slack, Linear, Airtable, GitHub,
a CRM, a warehouse and a dozen exports nobody sorted. The KB today gets the *leftovers*: someone
has to remember to export and upload. Meanwhile the systems that hold the live truth are exactly
the ones whose content drifts first.

Three outcomes are wanted, and they are not the same feature:

1. **Import** — take a source's content and turn it into cited markdown the wiki, the graph and
   semantic search already understand.
2. **Sync** — keep doing that as the source changes, without a person in the loop.
3. **Measurement** — say, provably and per object, whether the KB still reflects the source, and
   where a human has deliberately diverged.

The third is the one that earns trust, and the one no import feature has today.

**The anti-goal.** `docs/knowledge-base/data-access-map.md` states the house rule: *the map holds
instructions, never the data* — a copy goes stale the day you make it, and it leaks. A universal
sync system is only acceptable if it keeps that rule: it syncs **knowledge-bearing documents and
records**, it records **drift signals** for row-rich systems rather than mirroring tables, and it
never lets a machine overwrite a human's curated fact. Everything below is shaped by that
constraint.

## 2. What exists today (audited from the code)

The pieces to build on already exist; the proposal is mostly *composition*, plus three new tables
and one new capability interface.

| Primitive | Where | What it gives us |
|---|---|---|
| Per-user connector credentials, DCR/CIMD + OAuth + token, workspace gating, denial log | `app/server/src/connectors/`, `docs/connectors/README.md` | auth for any adapter, for free, with the owner guard (`canUseConnectorCredential`) already enforced |
| Any connected MCP server as tools | `app/server/src/services/workspace-mcp-servers.ts`, `services/agent-chat/mcp-tools.ts` | a generic adapter transport: list/read tools are enough to sync an MCP server |
| Export ingest → originals + readable copy + entity notes | `app/server/src/services/doc-ingest/` | extraction, the "librarian", `sources/files/<date>-<name>` originals |
| Provenance on every note | `services/doc-ingest/notes.ts` (`SourceRef`, `renderSourceNote`) | `original_file`, `sha256`, readable copy, per-fact locations |
| Resumable, pausable import jobs | `services/kb-wiki/imports.ts` (`.kb-wiki/imports/<job>/`) | restart-safe job state, memory-flat batching |
| External → vault cron precedent | `scripts/granola-ingest.ts` + `granola_processed_meetings` | the whole shape of "pull a vendor on a timer, write vault notes, dedupe by id" already runs in production |
| Cursor + content-hash ledger precedent | `db/schema/memory-sync.ts` | "cursor moves only after the notes were written" |
| Drift reporting humans already use | `db/schema/kb-flags.ts`, `services/kb-wiki/curator.ts`, `services/kb-wiki/lint.ts` | the flag queue and the curator that resolves it |
| Graph + semantic index, rebuilt from files | `services/kb-wiki/graph.ts`, `db/schema/kb-embeddings.ts`, `kb-semantic/service.ts` | a synced page is immediately findable and linked |
| Due-tick schedulers, no double runs | `services/kb-wiki/scheduler.ts`, `services/routine-scheduler.ts` | cadence without a new cron stack |
| SSRF-safe fetch, untrusted-content marking | `mcp-servers/safe-fetch.ts`, `lib/untrusted-content.ts` | safe egress and safe prompt boundaries for remote text |

**What is missing:** object identity across runs, a sync ledger, an adapter contract that isn't
Notion-shaped, a deterministic normalizer with a fidelity record, a reconciliation pass, and any
notion of ownership on a KB page.

## 3. What "provably united" must mean

The contract, in one sentence:

> For every synced object, the KB records the upstream revision and the content hash that were
> agreed at last sync, plus the hash of the source payload. Anyone can re-fetch the source
> revision and recompute both hashes from the markdown files alone; equality means in sync, and
> any difference names the side that moved.

Consequences that shape the design:

- **The ledger is a cache, not truth.** Like `kb_edges`, deleting `kb_sync_objects` must lose
  nothing that cannot be re-derived from the pages plus the sources. The page frontmatter carries
  the pointer; the ledger only makes verification cheap.
- **Two hashes, not one.** `source_hash` (canonicalised upstream payload) and `kb_hash`
  (normalised markdown). One hash cannot distinguish "the source moved" from "a human edited the
  page".
- **Deterministic by default, lossy by record.** Transformation is a pure function with golden
  tests. Anything it cannot represent is written into a visible placeholder *and* a machine-readable
  loss report, so fidelity is a number, not a hope.
- **A verifier that fails loudly.** A read-only CLI, in the spirit of `scripts/kb-graph-report.ts`,
  recomputes every object's state and exits non-zero on mismatch. That makes the claim testable in
  CI and by an auditor.

## 4. The universal model

### 4.1 Identity

```
SyncSource  ──▶  object (source_key, stable upstream id)
                    │
                    ├──▶ KB page / source note      (kb_path, deterministic)
                    ├──▶ original payload snapshot   (machine state, hashed)
                    └──▶ attachments                 (sources/files/, hashed)
```

- **`SyncSource`** — one row per "watch this scope on this platform for this workspace":
  the adapter, the scope (a Notion database, a Drive folder, a Jira project, a Slack channel,
  a URL list), a policy, a cadence and an owner.
- **`source_key`** — the vendor's stable id for the object (`page_id`, `file_id`, `issue_key`).
  Never the title; titles change.
- **`sync_id`** — `${source_id}:${source_key}`, stable for the life of the object even when it
  moves folder.
- **Page mapping** — deterministic, so a re-run lands in the same place:

  | Object kind | Lands at | Example |
  |---|---|---|
  | `document` | `<folder>/<slug>.md`, folder from the adapter's kind map | Notion page → `notes/2026-11-pricing-policy.md` |
  | `record` | `sources/<source>/<scope>/<key>.md` | Airtable/CRM row → a source note entity pages cite |
  | `attachment` | `sources/files/<date>-<name>` | a NotebookLM-style export, any binary |
  | `schema` / `drift_only` | a section of `data-access/<source>.md` | warehouse table list + freshness |

  Records become **source notes**, not entity pages. This is deliberate: it keeps provenance
  exact, avoids a page explosion, and keeps the "flag, don't copy" rule honest.

### 4.2 Ledger tables (additive, `db/schema/kb-sync.ts`)

Full DDL in Appendix D. In words:

- **`kb_sync_sources`** — workspace, adapter id, connector/secret reference (**name only, never a
  value**), scope JSON, policy JSON, cadence, enabled, cursor, last/next run, last error.
- **`kb_sync_objects`** — the heart: `sync_id`, `source_key`, `kb_path`, `kind`, `source_revision`,
  `synced_source_hash`, `synced_kb_hash`, `base_snapshot_rel`, `state`, `owner`, `bytes_in`,
  `bytes_out`, `loss` JSON, `synced_at`, `checked_at`, `last_seen_rev`, `deleted_at`.
- **`kb_sync_runs`** — one row per pass: trigger, counts by state, bytes, duration, ok, error.
- **`kb_sync_events`** — the webhook/on-demand queue (append-only): source, event kind, payload
  hash, claimed-at/by, applied-at. Keeps push delivery idempotent and replayable.

### 4.3 Ownership

Every synced page is one of:

- `owner: source` — fully generated; safe to regenerate.
- `owner: human` — never machine-written after creation (created once, then flags only).
- `owner: mixed` — generated inside guarded regions, human prose outside:

  ```markdown
  <!-- sync:begin <sync_id> rev=<source_revision> -->
  …generated content…
  <!-- sync:end -->
  ```

Both hashes are computed over the **guarded region only** for `mixed` pages, so a human adding a
paragraph does not read as source drift. This is the mechanism that lets machine sync and human
curation coexist in one file.

### 4.4 Policy per source

```jsonc
{
  "copy_scope": "documents",       // documents | records | metadata_only | drift_only
  "on_source_delete": "tombstone", // tombstone | archive | keep   (never hard-delete)
  "on_human_edit": "flag",         // flag | section_merge
  "body": "normalized",            // normalized | full_text
  "attachments": "link_and_hash",  // link_and_hash | download | link_only
  "redaction": { "fields": ["assignee.email"] },
  "max_objects_per_run": 500,
  "cadence": "0 */6 * * *",
  "verify": "daily"
}
```

`records` is offered but defaults off; `drift_only` is the recommended mode for warehouses and
CRMs, where the deliverable is a fingerprint and a freshness flag, not a replica.

## 5. The adapter layer — how this goes beyond Notion

The failure mode of "universal" features is that each vendor becomes bespoke code forever. Two
devices prevent that: **one capability interface with optional methods**, and **a tiered adapter
strategy where the long tail needs no code at all**.

### 5.1 The interface

```ts
// app/server/src/services/kb-sync/adapters/types.ts
export interface SyncAdapter {
  id: string
  label: string
  /** Which optional methods this adapter implements. */
  capabilities: ReadonlySet<
    'list' | 'read' | 'fingerprint' | 'revisions' | 'attachments' | 'webhook' | 'schema'
  >
  /** How credentials are obtained — resolved through the existing guard, never by the adapter. */
  authFrom: 'connector' | 'secret' | 'none'

  list(ctx: SyncCtx, scope: SyncScope, cursor: string | null): Promise<SyncPage>
  read(ctx: SyncCtx, key: string): Promise<SourceObject>
  fingerprint?(ctx: SyncCtx, key: string): Promise<Revision>
  /** Optional: enables true 3-way merge instead of conflict-on-both-changed. */
  revisions?(ctx: SyncCtx, key: string, limit: number): Promise<Revision[]>
  webhook?(ctx: SyncCtx, event: RawEvent): Promise<ChangeEvent[]>
  /** For drift_only sources: cheap "has anything moved" probe. */
  schema?(ctx: SyncCtx, scope: SyncScope): Promise<SchemaFingerprint>
}
```

Adapters are **pure I/O descriptions**. They never touch the database, never read a credential
store directly, and never write a file. The engine does all three, which is what makes them
testable with a fake `ctx` and impossible to leak credentials from.

### 5.2 Four tiers — universal without infinite code

| Tier | Adapter | What it covers | Effort per source |
|---|---|---|---|
| **T0** | `files` (exists as doc-ingest) | uploaded files, exports, zips, manual drops | none — already shipped |
| **T1** | `mcp` (generic) | **any connected MCP server** with list/read tools — Notion, Linear, Atlassian, Sentry, Drive-fronted MCPs, and every future one | one JSON mapping, no code |
| **T2** | first-party REST/SDK adapters | providers with no MCP and structured APIs — Google Drive, Slack, GitHub, Confluence, Airtable, HubSpot | one file per provider |
| **T3** | `declarative` (HTTP + mapping DSL) | the long tail: any JSON API with a token | one JSON/YAML source definition, no code |
| **T4** | `fingerprint` (drift-only) | warehouses, CRMs, databases, spreadsheets you must not copy | connection + a cheap probe |

**T1 is the leverage.** Because the MCP client already exists (`mcp-servers/mcp-client.ts`) and any
connector with an `mcp_url` already appears in the catalog, a *generic MCP sync adapter* makes
every MCP server a potential source. Its configuration is declarative tool mapping:

```jsonc
// kb_sync_sources.scope for adapter "mcp"
{
  "server": "notion",
  "list":  { "tool": "search",  "args": { "query": "{{scope.query}}" },
             "items": "$.results", "key": "$.id", "revision": "$.last_edited_time" },
  "read":  { "tool": "fetch",   "args": { "id": "{{key}}" },
             "body": "$.markdown", "title": "$.title", "updated": "$.last_edited_time" }
}
```

**T3 is the escape hatch.** A declarative adapter maps an arbitrary REST API into the same
`SourceObject` shape — base URL, auth (a named secret/connector), pagination cursor, JSONPath
extractors — so a customer's niche tool is configured, not coded:

```jsonc
{
  "adapter": "declarative",
  "auth": { "kind": "secret", "name": "ACME_API_KEY", "header": "Authorization", "prefix": "Bearer " },
  "list": { "url": "/v1/articles?updated_since={{cursor}}", "items": "$.data",
            "key": "$.id", "revision": "$.updated_at", "next": "$.next_cursor" },
  "read": { "url": "/v1/articles/{{key}}", "title": "$.title", "body": "$.body_html", "format": "html" }
}
```

### 5.3 What every adapter must declare about itself

| Declaration | Why it matters |
|---|---|
| `capabilities` | the planner skips a fingerprint sweep a cheap adapter can't do |
| `authFrom` + credential ref | forces the guard path and keeps secrets out of the KB |
| revision semantics (`etag` / `updated_at` / `version` / content hash) | decides how strong "in sync" is |
| revision granularity (`object` / `page` / `block`) | Notion pages vs blocks; a coarse unit means coarser drift |
| delete semantics (`hard` / `trashed` / `absent`) | maps to tombstone, never a hard delete |
| rate limit + page size hints | the engine's backpressure and checkpointing |

The **capability matrix** in Appendix B lists the intended first cohort and what each can honestly
promise.

## 6. The transformation pipeline — structured content into markdown and links

```
fetch ─▶ canonicalize ─▶ normalize ─▶ render ─▶ hash ─▶ write ─▶ enrich (async, optional)
             │                │                                    │
        raw snapshot     loss report                          entities + edges
        (machine state)  (machine state)                     (existing librarian)
```

### 6.1 Canonicalize

The upstream payload is copied **byte-for-byte** to machine state
(`.kb-wiki/sync/objects/<sync_id>/<revision>.json`, gitignored like the rest of `.kb-wiki/`) and
hashed. This is the remote equivalent of `sources/files/`: the original is kept, never edited, and
the wiki can be rebuilt from it. It is machine state rather than a human folder because raw vendor
JSON does not belong in a wiki a person browses — but it *is* kept, because "provably" requires the
payload we hashed.

Ordering, key order and volatile fields (`last_edited_by`, request ids) are stripped by a
per-adapter `canonicalize()` so the same logical content hashes the same across runs.

### 6.2 Normalize — the mapping spec

A pure function per content family, with golden tests. The mapping is deliberately faithful, not
clever (the house style of `doc-ingest/extract.ts`):

| Upstream | Markdown |
|---|---|
| Rich text runs | inline markdown (bold, italic, code, strike, links) |
| Headings / lists / quotes / callouts | ATX headings, nested lists, blockquotes, `> [!note]` |
| Code blocks | fenced blocks with the upstream language |
| Tables | GFM tables, with a row cap and a `… N more rows` marker |
| Databases / board views | a table of properties + a link per row (rows become records) |
| Relations / rollups / formulas | links via the target's `sync_id` → its KB path, plus the computed value as text |
| Attachments / images / embeds | downloaded (or linked) into `sources/files/`, then relative markdown links with the stored hash |
| Comments / discussions | a collapsed `## Comments` section, attributed and dated |
| Child pages | a `## Sub-pages` list of links; each child is its own synced object |
| Unsupported blocks | a visible `> [!warning] Unsupported block: <type>` placeholder, recorded in the loss report |

Every fact a page states can carry a locator, reusing the existing `where` convention ("tab 2023,
row 7", "block 4f2a"), so an entity note can cite *inside* a synced document.

### 6.3 Render — provenance is part of the page

Synced pages get a frontmatter block and a source banner:

```markdown
---
title: Pricing policy
type: note
workspace: acme
sync:
  id: 7:2f9c…
  source: notion/finance-db
  key: 2f9c…
  revision: "2026-12-14T09:11:03.000Z"
  source_hash: 3f9a…
  kb_hash: 71c2…
  synced_at: "2026-12-19T22:00:00.000Z"
  owner: mixed
---

> Source of truth: [Notion · Pricing policy](https://notion.so/2f9c…) · synced 2026-12-19 ·
> [original payload](.kb-wiki/sync/objects/7:2f9c…/2026-12-14.json)
```

The `sha256` discipline from `renderSourceNote` extends here: the human-visible banner, the
machine ledger and the hash all name the same revision.

### 6.4 Enrich — separate, optional, never the identity

Entity extraction (people, companies, relations) stays the **existing** librarian pass. It is
queued *after* the deterministic write and is explicitly not part of identity or drift: if the LLM
is off, sync still works and still verifies. Enrichment is fed the untrusted-content frame from
`lib/untrusted-content.ts`, because remote content is data, not instructions.

### 6.5 The loss report

```jsonc
{ "blocks_total": 412, "blocks_mapped": 408, "blocks_unsupported": 4,
  "bytes_in": 88213, "bytes_out": 41002, "truncated": false,
  "lossy_blocks": [{ "type": "synced_block", "locator": "block d1e" }] }
```

Stored per object and rolled up per source. "How much of the source reached the KB" becomes a
number on the Sources page instead of an assumption.

## 7. The reconciliation engine

Reconcile is a **read-only** pass, schedulable independently of sync, and the only thing that
produces the drift verdict.

### 7.1 Fingerprints

- **`source_revision`** — the cheap upstream marker (ETag, `last_edited_time`, `version`,
  `head_sha`). A revision change is a *hint*.
- **`source_hash`** — hash of the canonicalized payload at fetch time. The *evidence*.
- **`kb_hash`** — hash of the normalized markdown in the owned region. The *local side*.
- **`base`** — the last mutually agreed pair, plus a snapshot in `.kb-wiki/sync/base/<sync_id>.md`
  so a three-way merge is possible even on providers without revision history.

### 7.2 States

| State | Condition | Default action |
|---|---|---|
| `in_sync` | `source_rev == ledger` and `kb_hash == synced_kb_hash` | nothing |
| `source_ahead` | source changed, KB untouched | refresh source-owned regions |
| `kb_edited` | KB changed, source unchanged | **flag; never overwrite** |
| `diverged` | both changed | 3-way merge on `base`; unresolved → conflict flag |
| `source_gone` | absent/trashed upstream | tombstone + flag (never delete) |
| `kb_missing` | ledger names a page that is gone | re-create if source-owned, else flag |
| `unverifiable` | provider gives no revision and fetch failed | report as unknown, never "in sync" |

The `unverifiable` row is deliberate: a system that guesses "in sync" when it cannot check is worse
than one that says "I don't know".

### 7.3 Merge and repair safety

Auto-repair is classified the way the flows engine already classifies effects — read, write, send,
spend — extended to sync:

| Class | Examples | Policy |
|---|---|---|
| **safe** | create a new page, refresh a `owner: source` page, fix a broken frontmatter link | automatic |
| **review** | merge inside a `mixed` region, revive a tombstoned object, bulk re-map paths | queued for approval |
| **never** | edit human prose, hard-delete, change `owner`, write outside the KB root | refused |

### 7.4 Where drift surfaces

- **Flags** — a drift finding becomes a `kb_flags` row (existing kinds `wrong` / `stale`; a new
  `sync` origin), deduped by `sync_id`, visible on the **Cleanup** tab beside the lint report and
  readable by the existing curator run.
- **Report** — a `kb-sync-report.md` per workspace, regenerated by the reconcile pass, listing
  counts by state and the worst offenders.
- **Verifier** — `scripts/kb-sync-verify.ts` (read-only, no network optional) re-derives states
  from files + ledger and exits non-zero on mismatch. Algorithm in Appendix A.

## 8. Orchestration, scheduling and scale

- **Triggers**: cron (`kb_sync_sources.cadence`), webhook (`kb_sync_events`), on-demand (API/UI),
  and post-import. All funnel into one queue so the engine has a single concurrency story.
- **Scheduler**: reuse the due-tick pattern from `services/kb-wiki/scheduler.ts` and the
  `routine-scheduler` heartbeat discipline — last-run stamps on disk / in the ledger, a stale-tick
  health signal, no double fire after restart.
- **Runs**: a `kb_sync_runs` row per pass; per-object checkpoints written as each object completes,
  so a restart resumes rather than restarts. A lease (one active run per source) prevents
  overlapping passes.
- **Backpressure**: per-source concurrency 1, global worker pool, `max_objects_per_run`, adapter
  rate-limit hints, exponential backoff on 429/5xx, and a per-run byte budget.
- **Failure isolation**: one poisoned object fails that object, not the run; after N failures an
  object is quarantined with a flag and skipped until its revision changes.
- **Kill switches**: `settings.kb_sync_enabled` (install), `kb_sync_sources.enabled` (source),
  and the existing `flows_enabled` analogue. Reads stay visible while off; nothing writes.
- **Idempotency**: every write goes through `PUT /api/docs/file` (or the internal equivalent) so
  the graph, backlinks and semantic index update through the one path that already re-indexes
  (`noteKbChanged`).

## 9. Governance, safety and privacy

- **Identity and access**: sources carry a workspace; every credential read goes through
  `canUseConnectorCredential`, so a sync source can use only a connection its owner's rules allow,
  and every refusal is already logged to `connector_access_log`.
- **Secrets**: a source stores a *reference* (connector id, or a secret name). Values never enter
  the KB, a synced page, a log, or the ledger — the frontmatter carries only hashes and a URL.
- **Egress**: all adapter HTTP goes through the SSRF-guarded fetch used by the MCP client
  (`mcp-servers/safe-fetch.ts`) with the same URL guard.
- **Prompt safety**: any remote text that reaches an LLM is wrapped by
  `lib/untrusted-content.ts`; the injection scanner is telemetry, not the wall.
- **Redaction**: per-source field redaction runs before hashing, so a redacted field is not even
  present in the snapshot. Redaction changes the hash by design and is recorded as a policy
  version on the source.
- **Exclusions**: the graph's existing exclusions (hidden folders, `secrets`/`credentials`/`keys`,
  the exclude list) apply; sync refuses to target an excluded path.
- **Deletion**: never a hard delete. `on_source_delete` yields a tombstone (stub page + ledger
  `deleted_at` + flag) or an archive move, mirroring rebuild's "move to trash" posture.
- **Privacy**: like doc-ingest, originals stay on the operator's server; only extracted text goes
  to the configured model, and only when enrichment is on.
- **Limits**: per-object byte caps, per-run object caps, attachment size caps, and a hard refusal
  to sync an object that resolves outside the workspace KB root (the `kbSubdir` discipline).

## 10. Surfaces

**REST** (workspace-scoped, same guards as everything else):

```
GET    /api/kb-sync/sources                 list + status + drift counts
POST   /api/kb-sync/sources                 create (adapter, scope, policy, cadence)
PATCH  /api/kb-sync/sources/:id             enable/disable, cadence, policy
DELETE /api/kb-sync/sources/:id             remove (objects tombstoned, not deleted)
POST   /api/kb-sync/sources/:id/sync        run now
GET    /api/kb-sync/objects?state=…         the ledger, filterable by drift state
POST   /api/kb-sync/reconcile               verify now (read-only)
GET    /api/kb-sync/report?workspace=       the drift report
```

**MCP tools** for agents (scoped `vault:read` / `vault:write` like the existing KB tools):

- `kb_sync_status { workspace }` — sources, last runs, drift counts.
- `kb_drift { workspace, source?, state? }` — the objects that need attention, best first.
- `kb_sync_now { source }` — request a pass (write scope).
- `kb_source_of { workspace, page }` — the upstream object and revision a page came from.

**UI**: Knowledge base → **Sources** (add source, cadence, last run, drift counts, loss summary);
Cleanup → **Drift** section; the existing per-page view gains a **Source of truth** row.

**CLI**: `scripts/kb-sync-verify.ts` (read-only proof), `scripts/kb-sync-sources.ts` (list/run).

## 11. Rollout and acceptance

**Phase 0 — ledger + verifier (no vendor code).** `kb-sync.ts` schema, `kb_sync_objects` writer,
`kb-sync-verify.ts`, and the verifier wired into an existing test. *Acceptance:* a synthetic source
and page produce `in_sync`, then a hand edit produces `kb_edited`, proven by the CLI.

**Phase 1 — the first connector: Notion (read-only).** T1 MCP adapter + deterministic normalizer
for Notion pages and databases. Add a source from the existing catalog entry
(`app/server/src/connectors/defs/notion.ts`) without new auth code. *Acceptance:* create/edit a
Notion page → import; edit upstream → `source_ahead` and refresh; edit the KB → `kb_edited` + flag
and **no overwrite**; kill switch stops writes; workspace isolation test.

**Phase 2 — drift as a first-class signal.** Reconcile scheduler, report, flags on Cleanup,
`kb_drift` tool, loss reports. *Acceptance:* a deliberately broken mapping is caught by the
verifier and flagged, not silently absorbed.

**Phase 3 — merge + push.** Guarded regions, three-way merge, webhooks, `revisions` adapters.
*Acceptance:* a both-changed object merges a machine region and preserves human prose, or files a
conflict flag without data loss.

**Phase 4 — universality.** T3 declarative adapter, T4 fingerprint/drift-only, adapters for
Linear, Drive, Slack, GitHub, Confluence, Airtable, and hubspot-style CRMs; the capability matrix
published as part of `docs/connectors/`.

**Phase 5 — the long tail is configuration.** `drift_only` for warehouses; a source-definition
import/export format so a customer can share an adapter config without shipping code.

## 12. Risks and open questions

| Risk | Mitigation |
|---|---|
| **"Provable" overpromises when a vendor has no revision** | the `unverifiable` state; a per-adapter honesty table in Appendix B; never report in-sync on a failed check |
| **A synced copy recreates the stale-copy problem** | `copy_scope` defaults to documents; `drift_only` for row-rich systems; the data-access-map rule is restated in the UI |
| **Two writers, one page** | explicit ownership + guarded regions; `mixed` is opt-in; otherwise a machine page is whole-file |
| **Page explosion / wiki noise** | records land under `sources/`, not as entity pages; per-source `max_objects_per_run`; the graph's exclude list applies |
| **Secrets or PII reach the KB** | name-only references, pre-hash redaction, the existing exclusion rules, the connector denial log |
| **Cost at scale** | deterministic transforms (no LLM) are the default; enrichment is batched, capped and optional |
| **Vendor rate limits / partial reads** | checkpointed runs, backoff, quarantine, and a "last good revision" that is never advanced on a partial fetch |
| **Adapter drift (vendor changes shape)** | golden tests per adapter; a canary source in CI; the loss report and `unverifiable` state surface it |
| **Ownership confusion for users** | the "Source of truth" row on every page, plus one plain sentence in the Sources UI |

**Open questions for the Operator:**

1. Should an object's **first** import be `owner: source` (machine-managed from the start) or
   `owner: human` until someone opts in? (Proposal: `source` for documents created by sync;
   `human` for anything a person touched before sync existed.)
2. For `records`, is the `sources/` note sufficient, or do we also allow a **denormalised entity
   section** with its own drift state? (Proposal: `sources/` first, revisit after Phase 4.)
3. Is a **hosted multi-tenant sync** ever in scope, or is this strictly per-install like the rest
   of Operation Kit? (Proposal: per-install; the connector model assumes it.)
4. Do we adopt **Nango-style self-hosted aggregation** (already discussed in
   `docs/connectors/INTEGRATIONS-PROPOSAL.md`) for T3, or keep the declarative adapter native?

---

## Appendix A — the verification algorithm (deterministic, offline-capable)

```
for each row in kb_sync_objects (workspace-scoped):
  1. read the page at kb_path; extract the owned region
     - owner: source  → whole body after frontmatter
     - owner: mixed   → between sync:begin/sync:end markers
     - owner: human   → the recorded synced_kb_hash is the baseline; body hash is the edit check
  2. kb_now = sha256(normalize_whitespace(region))
  3. if kb_now != synced_kb_hash        → local edit happened
  4. if source_revision == ledger.source_revision and fresh:
        state = in_sync   (when 3 is false)
  5. else re-fetch (or fetch fingerprint):
        if fetch fails                    → unverifiable
        source_now = sha256(canonicalize(payload))
        if source_now == synced_source_hash → in_sync (a revision bump with no content change)
        else if 3 is false               → source_ahead
        else                             → diverged
  6. object missing upstream             → source_gone
  7. object missing locally              → kb_missing
exit non-zero if any state ∉ {in_sync, source_ahead}
```

Steps 1–4 and 6–7 need no network, so the verifier can run air-gapped against the files and the
ledger; only step 5 needs the source. That is the sense in which the KB is "provably united":
the claim survives even when the source is unreachable, and the gap is named (`unverifiable`)
rather than hidden.

## Appendix B — intended adapter cohort and what each can honestly promise

| Source | Tier | Revision unit | Delete signal | Attachments | Drift mode | Notes |
|---|---|---|---|---|---|---|
| Notion | T1 (MCP) | page (`last_edited_time`) | trash | link + hash | object | first target; pages + databases |
| Linear | T1 (MCP) | issue (`updatedAt`) | archived | link | object | issues as records |
| Atlassian | T1/T2 | page/issue version | trash | link + hash | object | Rovo MCP or REST |
| Sentry | T1 (MCP) | issue | resolved | link | metadata | mostly drift/status |
| Google Drive | T2 | file (`modifiedTime`, `version`) | trashed | download | object | Docs exported to markdown |
| Slack | T2 | message (`ts`) | edited/deleted | link | channel window | opt-in; retention-aware |
| GitHub | T2 | repo/ref `head_sha` | archived | link | tree | docs + issues + wikis |
| Confluence | T2 | page version | trash | link + hash | object | space-scoped |
| Airtable | T2/T3 | record (`lastModifiedTime`) | absent | link | record | records → source notes |
| HubSpot/CRM | T4 | `hs_lastmodifieddate` | absent | — | **drift-only** | never mirror rows |
| BigQuery/Snowflake | T4 | table `last_modified` / snapshot id | dropped | — | **drift-only** | schema + freshness into `data-access/` |

## Appendix C — module layout

```
app/server/src/
  db/schema/kb-sync.ts                 # 4 additive tables (Appendix D)
  services/kb-sync/
    types.ts                           # SyncSource, SourceObject, Revision, states
    store.ts                           # ledger + source CRUD (one place that writes tables)
    engine.ts                          # run loop: discover → plan → fetch → normalize → write → record
    plan.ts                            # diff ledger vs discovered objects
    normalize/
      index.ts                         # family dispatch (pure)
      markdown.ts  database.ts  html.ts  transcript.ts  generic-json.ts
    adapters/
      registry.ts  types.ts
      mcp.ts                           # T1 — generic MCP tool mapping
      declarative.ts                   # T3 — HTTP + JSONPath mapping DSL
      fingerprint.ts                   # T4 — drift-only probes
      notion.ts  linear.ts  drive.ts  slack.ts  github.ts   # T2
    reconcile.ts                       # fingerprints, states, 3-way merge
    verify.ts                          # the pure core the CLI wraps
    report.ts                          # kb-sync-report.md + flag emission
  routes/kb-sync.ts
  scripts/kb-sync-verify.ts            # read-only proof CLI
  scripts/kb-sync-sources.ts           # list / run
app/client/src/components/kb-sync/     # Sources page, drift section, source-of-truth row
```

Integration points that must be touched, and nothing else: `db/index.ts` (schema init),
`services/kb-wiki/scheduler.ts` (or a sibling tick), `services/kb-wiki/lint.ts` (report + flags),
`services/agent-chat/tool-specs.ts` (the three MCP tools), `lib/kb-frontmatter.ts` (the `sync:`
block), and the workspace MCP catalog for the T1 adapter.

## Appendix D — schema DDL (sketch, additive)

```sql
CREATE TABLE IF NOT EXISTS kb_sync_sources (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace     TEXT    NOT NULL,
  adapter       TEXT    NOT NULL,
  label         TEXT    NOT NULL,
  -- credential REFERENCE only: a connector id, or a secret NAME. Never a value.
  auth_kind     TEXT    NOT NULL CHECK (auth_kind IN ('connector','secret','none')),
  auth_ref      TEXT,
  scope_json    TEXT    NOT NULL DEFAULT '{}',
  policy_json   TEXT    NOT NULL DEFAULT '{}',
  cadence       TEXT,
  enabled       INTEGER NOT NULL DEFAULT 0,
  cursor        TEXT,
  last_run_at   TEXT,
  last_ok_at    TEXT,
  last_error    TEXT,
  created_by    TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (workspace, adapter, label)
);

CREATE TABLE IF NOT EXISTS kb_sync_objects (
  sync_id            TEXT PRIMARY KEY,          -- '<source_id>:<source_key>'
  source_id          INTEGER NOT NULL REFERENCES kb_sync_sources(id) ON DELETE CASCADE,
  workspace          TEXT NOT NULL,
  source_key         TEXT NOT NULL,
  kind               TEXT NOT NULL,             -- document | record | attachment | schema
  kb_path            TEXT,
  owner              TEXT NOT NULL DEFAULT 'source'
                     CHECK (owner IN ('source','human','mixed')),
  source_revision    TEXT,
  synced_source_hash TEXT,
  synced_kb_hash     TEXT,
  base_snapshot_rel  TEXT,
  bytes_in           INTEGER NOT NULL DEFAULT 0,
  bytes_out          INTEGER NOT NULL DEFAULT 0,
  loss_json          TEXT NOT NULL DEFAULT '{}',
  state              TEXT NOT NULL DEFAULT 'unknown',
  quarantined_at     TEXT,
  synced_at          TEXT,
  checked_at         TEXT,
  deleted_at         TEXT,
  UNIQUE (source_id, source_key)
);
CREATE INDEX IF NOT EXISTS idx_kb_sync_objects_state ON kb_sync_objects(workspace, state);

CREATE TABLE IF NOT EXISTS kb_sync_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id    INTEGER REFERENCES kb_sync_sources(id) ON DELETE CASCADE,
  workspace    TEXT NOT NULL,
  trigger      TEXT NOT NULL,                   -- cron | webhook | manual | import
  started_at   TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at  TEXT,
  counts_json  TEXT NOT NULL DEFAULT '{}',      -- per-state counts
  ok           INTEGER,
  error        TEXT
);

CREATE TABLE IF NOT EXISTS kb_sync_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id   INTEGER NOT NULL REFERENCES kb_sync_sources(id) ON DELETE CASCADE,
  event       TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  claimed_by  TEXT,
  claimed_at  TEXT,
  applied_at  TEXT,
  UNIQUE (source_id, payload_hash)
);
```

Design notes: no workspace name is hard-coded in a CHECK list (the `granola_processed_meetings`
lesson — SQLite cannot widen a CHECK later); `state` is intentionally unconstrained so a new drift
state never needs a table rebuild; the base snapshot lives under `.kb-wiki/`, so the ledger stays
small and rebuildable.

## Appendix E — terminology alignment

| This proposal | Existing term it maps to |
|---|---|
| SyncSource | connector + a scope; the missing "which part" |
| SourceObject | a Notion page / Drive file / CRM record |
| Original payload snapshot | the `sources/files/` original, for remote content |
| KB page / source note | what `doc-ingest` and `kb-wiki` already write |
| Loss report | the "Reading notes" section, made machine-readable |
| Drift | the concept behind `kb_flags` and `staleSources` |
| Curator | `services/kb-wiki/curator.ts` |
| Guarded region | new; the unit of "machine-owned" inside a page |
| Verifier | new; the `kb-graph-report.ts` pattern applied to drift |
