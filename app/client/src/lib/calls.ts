// Calls in the event log (obj 902184). Server: app/server/src/routes/memory-calls.ts.
// A thin fetch layer so CallsPage can be rendered against a fake in tests.

export interface CallRow {
  id: number
  ref: string
  uid: string
  source: 'granola' | 'supercut' | 'phone' | 'upload' | 'other'
  title: string
  started_at: string
  ended_at: string | null
  meeting_type: 'internal' | 'client' | 'prospect' | 'unknown'
  company: string | null
  segment_count: number
  recording_url: string | null
  source_url: string | null
  visibility: 'workspace' | 'restricted'
  file: 'workspace' | 'restricted'
}

export interface IntakeToken {
  id: number
  workspace: string
  name: string
  token_prefix: string
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

export interface UnsortedCall {
  id: number
  uid: string
  source: string
  title: string
  started_at: string
  reason: string
  suggested_workspace: string | null
}

/** What a purge removed (or, on a dry run, would remove) from one memory file (obj 902185). */
export interface PurgeCounts { events: number; calls: number; segments: number; links: number; digests: number; attendees: number }
export interface PrivacyOutcome { dry_run: boolean; files: Array<{ file: string; preview: PurgeCounts; rows_removed?: number }>; rows_removed: number }
export const RETENTION_FIELDS = ['events', 'tool_results', 'call_internal', 'call_client', 'call_prospect'] as const
export type RetentionField = typeof RETENTION_FIELDS[number]
export type RetentionDays = Record<RetentionField, number | null>

export interface ApiError { status: number; code?: string; error: string }

export type Result<T> = { ok: true; data: T } | { ok: false; err: ApiError }

export interface CallsApi {
  list(workspace: string): Promise<Result<{ calls: CallRow[]; ingest_enabled: boolean }>>
  upload(workspace: string, file: File, meta: { title?: string; started_at?: string }): Promise<Result<{ results: Array<{ ok: boolean; outcome?: string; error?: string }> }>>
  tokens(workspace: string): Promise<Result<{ tokens: IntakeToken[] }>>
  createToken(workspace: string, name: string): Promise<Result<{ token: string }>>
  revokeToken(id: number): Promise<Result<unknown>>
  unsorted(): Promise<Result<{ calls: UnsortedCall[] }>>
  assign(id: number, workspace: string): Promise<Result<unknown>>
  dismiss(id: number): Promise<Result<unknown>>
  /** obj 902185: recorded purges (admin in the browser). `dryRun` only counts. */
  forgetPerson(workspace: string, who: { name?: string; email?: string }, dryRun: boolean): Promise<Result<PrivacyOutcome>>
  forgetCompany(workspace: string, company: string, dryRun: boolean): Promise<Result<PrivacyOutcome>>
  retention(): Promise<Result<{ days: RetentionDays; last_run: string | null }>>
  saveRetention(days: Partial<RetentionDays>): Promise<Result<{ days: RetentionDays }>>
}

async function call<T>(path: string, init: RequestInit = {}): Promise<Result<T>> {
  try {
    const res = await fetch(`/api/memory${path}`, { credentials: 'include', ...init })
    const body = await res.json().catch(() => ({})) as Record<string, unknown>
    if (!res.ok || body.ok === false && typeof body.error === 'string') {
      return { ok: false, err: { status: res.status, code: typeof body.code === 'string' ? body.code : undefined, error: typeof body.error === 'string' ? body.error : `Request failed (${res.status})` } }
    }
    return { ok: true, data: body as T }
  } catch {
    return { ok: false, err: { status: 0, error: 'Could not reach the server' } }
  }
}

const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

export const callsApi: CallsApi = {
  list: ws => call(`/calls?workspace=${encodeURIComponent(ws)}&limit=100`),
  upload: (ws, file, meta) => {
    const fd = new FormData()
    fd.set('workspace', ws)
    if (meta.title) fd.set('title', meta.title)
    if (meta.started_at) fd.set('started_at', new Date(meta.started_at).toISOString())
    fd.set('file', file, file.name)
    return call('/calls/upload', { method: 'POST', body: fd })
  },
  tokens: ws => call(`/call-intake/tokens?workspace=${encodeURIComponent(ws)}`),
  createToken: (ws, name) => call('/call-intake/tokens', json({ workspace: ws, name })),
  revokeToken: id => call(`/call-intake/tokens/${id}`, { method: 'DELETE' }),
  unsorted: () => call('/calls-unsorted'),
  assign: (id, ws) => call(`/calls-unsorted/${id}/assign`, json({ workspace: ws })),
  dismiss: id => call(`/calls-unsorted/${id}/dismiss`, json({})),
  forgetPerson: (ws, who, dryRun) => call('/privacy/forget-person', json({ workspace: ws, ...who, dry_run: dryRun })),
  forgetCompany: (ws, company, dryRun) => call('/privacy/forget-company', json({ workspace: ws, company, dry_run: dryRun })),
  retention: () => call('/privacy/retention'),
  saveRetention: days => call('/privacy/retention', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(days) }),
}

export const MEETING_TYPE_LABEL: Record<CallRow['meeting_type'], string> = {
  internal: 'Internal', client: 'Client', prospect: 'Prospect', unknown: 'Unknown',
}
export const SOURCE_LABEL: Record<string, string> = {
  granola: 'Granola', supercut: 'Supercut', phone: 'Phone', upload: 'Upload', other: 'Other',
}
