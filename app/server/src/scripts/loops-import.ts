#!/usr/bin/env tsx
/**
 * Import the old loops into the new model (obj 902225, docs/design/LOOPS.md §12.2).
 * DRY RUN by default: prints the proposal per bot and writes nothing.
 *
 *   tsx src/scripts/loops-import.ts --workspace operationkit                 # dry run
 *   tsx src/scripts/loops-import.ts --workspace operationkit --json          # dry run as JSON
 *   tsx src/scripts/loops-import.ts --workspace operationkit --calls-card <id|none> --raise
 *
 * `--raise` (needs settings.loops_enabled='1') makes the Knowledge base update
 * loop first, then the import loop carrying the numbered list, and raises ONE
 * decision on it. The loops are created when the person answers that decision
 * (the decide route applies it). Vault files are only read, never changed.
 *
 * Options: --owner <bot slug> (default operation-kit-dev) · --requester <username>
 * (default: the first admin) · --origin-card <id> (default 902225, the import card)
 * · --old-loops <workspace folder> (default operator) · --no-old-loops.
 */
import { initDb, getDb } from '../db/index.js'
import { knowledgeBaseRoot } from '../lib/knowledge-base-root.js'
import { defaultLoopBotDeps } from '../services/loops/access.js'
import { buildImportProposal, proposalLines, raiseLoopImport, OLD_LOOPS_WORKSPACE_DEFAULT } from '../services/loops/import.js'

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? (process.argv[i + 1] ?? null) : null
}

initDb()
const db = getDb()
const workspace = arg('workspace')?.trim()
if (!workspace) {
  console.error('Pass --workspace <slug>.')
  process.exit(2)
}
const callsRaw = arg('calls-card')?.trim()
const callsCard = callsRaw === 'none' ? 'none' as const : callsRaw ? Number(callsRaw.replace(/^#/, '')) : undefined
if (typeof callsCard === 'number' && !(Number.isInteger(callsCard) && callsCard > 0)) {
  console.error('--calls-card takes a card number or none.')
  process.exit(2)
}
const oldLoops = process.argv.includes('--no-old-loops') ? null : (arg('old-loops')?.trim() || OLD_LOOPS_WORKSPACE_DEFAULT)
const base = { workspace, kbRoot: knowledgeBaseRoot(), bots: defaultLoopBotDeps, callsCard, oldLoopsWorkspace: oldLoops }

if (!process.argv.includes('--raise')) {
  const p = buildImportProposal(db, base)
  if (process.argv.includes('--json')) console.log(JSON.stringify(p, null, 2))
  else {
    console.log(`DRY RUN — nothing written. ${p.workspace}: ${p.totals.bots} list(s), ${p.totals.loops} proposed loop(s), ${p.totals.cards} card(s), ${p.totals.lines_without_card} line(s) with no card, ${p.totals.old_todos} old to-do(s).`)
    for (const l of proposalLines(p)) console.log(l)
  }
  process.exit(0)
}

const username = arg('requester')?.trim()
const who = (username
  ? db.prepare('SELECT id, username FROM users WHERE username = ?').get(username)
  : db.prepare("SELECT id, username FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get()) as { id: number; username: string } | undefined
if (!who) {
  console.error(username ? `No user "${username}".` : 'No admin user found; pass --requester <username>.')
  process.exit(2)
}
const originRaw = arg('origin-card')
const r = raiseLoopImport(db, {
  ...base,
  ownerBot: arg('owner')?.trim() || undefined,
  requestedByUserId: who.id,
  originCard: originRaw ? Number(originRaw.replace(/^#/, '')) : 902225,
})
if (!r.ok) {
  console.error(`NOT RAISED (${r.code}): ${r.error}`)
  if (r.proposal) for (const l of proposalLines(r.proposal)) console.error(l)
  process.exit(1)
}
console.log(`${r.reused ? 'ALREADY RAISED' : 'RAISED'}: run ${r.run_id}, decision #${r.decision_id} on L-${r.import_loop_id}` +
  `${r.kb_loop_id != null ? `; Knowledge base update loop L-${r.kb_loop_id}` : ''}; requester ${who.username}.`)
process.exit(0)
