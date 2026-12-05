#!/usr/bin/env tsx
/**
 * The nightly pointer pass over the event log, run by hand (obj 902188,
 * docs/design/EVENT-LOG-MEMORY.md §11). Dry run by default.
 *
 *   tsx src/scripts/memory-consolidate.ts                                  # dry run, every bot on memory_derived_notes_bots
 *   tsx src/scripts/memory-consolidate.ts --bot operation-kit-dev --apply  # incremental, from the bot's cursor
 *   tsx src/scripts/memory-consolidate.ts --bot operation-kit-dev --rebuild --apply   # full rebuild (recovery)
 *   tsx src/scripts/memory-consolidate.ts --inventory                      # routines that look like re-summarizers (read only)
 *
 * `--apply` writes only for bots on `settings.memory_derived_notes_bots`. It
 * never changes where the knowledge base lives and never touches a routine.
 */
import { initDb } from '../db/index.js'
import { inventoryResummarizingRoutines, runConsolidation } from '../services/memory-log/consolidate.js'

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? (process.argv[i + 1] ?? null) : null
}

initDb()
if (process.argv.includes('--inventory')) {
  const rows = inventoryResummarizingRoutines()
  if (!rows.length) console.log('No routine on this install looks like a knowledge re-summarizer.')
  for (const r of rows) console.log(`#${r.id} ${r.enabled ? 'ENABLED ' : 'disabled'} ${r.kind.padEnd(6)} ${r.cron_expr.padEnd(14)} ${r.name}  (matched: ${r.matched.join(', ')})`)
  process.exit(0)
}

const bot = arg('bot')?.trim()
const workspace = arg('workspace')?.trim()
const apply = process.argv.includes('--apply')
const r = runConsolidation({
  bots: bot ? [bot] : undefined,
  workspace: workspace || undefined,
  mode: process.argv.includes('--rebuild') ? 'rebuild' : 'incremental',
  dryRun: !apply,
})
if (!r.bots.length) console.log('No bot to sync: set settings.memory_derived_notes_bots or pass --bot.')
for (const b of r.bots) {
  console.log(`${b.dry_run ? 'DRY RUN' : 'APPLIED'} ${b.bot}@${b.workspace ?? '-'}: ${b.mode}${b.reason ? ` (${b.reason})` : ''}` +
    ` events ${b.from_event_id}→${b.through_event_id} read=${b.events_read} cards=${b.cards_touched}` +
    ` journal +${b.journal_added}/${b.journal_updated} updated` +
    `${b.more ? ', more to read' : ''}${b.error ? ` ERROR ${b.error}` : ''}`)
}
process.exit(r.ok ? 0 : 1)
