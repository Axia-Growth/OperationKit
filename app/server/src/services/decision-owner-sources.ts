/**
 * obj 905164 — the values of `decisions.owner_source` that are STAMPS (the human
 * owner recorded at creation, services/decision-owner-stamp.ts), as opposed to
 * routing's sources (`route`, `floor`, `escalated`, `manual`), which mean "this
 * person was explicitly asked". No imports: both sides read it.
 */
export const STAMP_SOURCES = ['chat', 'assignee', 'starter', 'goal_requester', 'wake', 'admin_fallback'] as const
export type StampSource = (typeof STAMP_SOURCES)[number]
export const FALLBACK_STAMP: StampSource = 'admin_fallback'

/** SQL list of the stamp sources, for `owner_source IN (...)`. Constants only. */
export const STAMP_SOURCES_SQL = STAMP_SOURCES.map(s => `'${s}'`).join(', ')

/** SQL: this decision row has an explicitly asked (routed) owner, not a stamp. */
export function routedOwnerSql(alias = 'd'): string {
  return `(${alias}.owner_user_id IS NOT NULL AND COALESCE(${alias}.owner_source, '') NOT IN (${STAMP_SOURCES_SQL}))`
}

export function isStampSource(source: string | null | undefined): source is StampSource {
  return !!source && (STAMP_SOURCES as readonly string[]).includes(source)
}

