// Forget a person or a company, and how long memory is kept (obj 902185).
// Admins only, on the Calls page. Every forget is checked first (a dry run that only
// counts), then confirmed; the server does a recorded purge that really removes the words
// (docs/wiki/Event-Log-Privacy.md). Server: app/server/src/routes/memory-privacy.ts.
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Alert, Button, Card, CardBody, CardHeader, Field, Input } from '../ui'
import {
  RETENTION_FIELDS,
  type CallsApi, type PrivacyOutcome, type RetentionDays, type RetentionField,
} from '../../lib/calls'

const RETENTION_LABEL: Record<RetentionField, string> = {
  events: 'Board, session and chat events',
  tool_results: 'Tool results',
  call_internal: 'Internal calls',
  call_client: 'Client calls',
  call_prospect: 'Prospect calls',
}

function summary(o: PrivacyOutcome): string {
  const t = o.files.reduce((a, f) => ({
    calls: a.calls + f.preview.calls, segments: a.segments + f.preview.segments, attendees: a.attendees + f.preview.attendees,
  }), { calls: 0, segments: 0, attendees: 0 })
  if (t.calls + t.segments + t.attendees === 0) return 'Nothing in this workspace\'s calls matches.'
  const parts = [
    t.calls ? `${t.calls} whole call${t.calls === 1 ? '' : 's'}` : '',
    t.segments ? `${t.segments} spoken turn${t.segments === 1 ? '' : 's'}` : '',
    t.attendees ? `${t.attendees} attendee entr${t.attendees === 1 ? 'y' : 'ies'}` : '',
  ].filter(Boolean).join(', ')
  return o.dry_run ? `This would remove ${parts}.` : `Removed ${parts}. It is gone from search and from the memory files.`
}

type Kind = 'person' | 'company'

function ForgetForm({ api, workspace, kind }: { api: CallsApi; workspace: string; kind: Kind }) {
  const [value, setValue] = useState('')
  const [preview, setPreview] = useState<PrivacyOutcome | null>(null)
  const [msg, setMsg] = useState<{ tone: 'verify' | 'alarm' | 'info'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { setPreview(null); setMsg(null) }, [workspace, value])

  const run = async (dryRun: boolean) => {
    const v = value.trim()
    if (!v) return
    setBusy(true)
    const r = kind === 'person'
      ? await api.forgetPerson(workspace, v.includes('@') ? { email: v } : { name: v }, dryRun)
      : await api.forgetCompany(workspace, v, dryRun)
    setBusy(false)
    if (!r.ok) { setMsg({ tone: 'alarm', text: r.err.error }); setPreview(null); return }
    setMsg({ tone: dryRun ? 'info' : 'verify', text: summary(r.data) })
    setPreview(dryRun ? r.data : null)
  }
  const check = (e: FormEvent) => { e.preventDefault(); void run(true) }
  const found = !!preview && preview.files.some(f => f.preview.calls + f.preview.segments + f.preview.attendees > 0)

  return (
    <form className="grid gap-2" onSubmit={check}>
      <Field
        label={kind === 'person' ? 'Person (name or email)' : 'Company (name or email domain)'}
        hint={kind === 'person' ? 'Removes every turn they spoke or that names them, and them from the attendee list.' : 'Removes every call with that company, whole.'}
      >
        <Input value={value} onChange={e => setValue(e.target.value)} placeholder={kind === 'person' ? 'jane@example.com' : 'example.com'} />
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" loading={busy && !found} disabled={!value.trim()}>Check</Button>
        {found && <Button type="button" size="sm" variant="danger" loading={busy} onClick={() => { void run(false) }}>Forget</Button>}
      </div>
      {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
    </form>
  )
}

function RetentionForm({ api }: { api: CallsApi }) {
  const [days, setDays] = useState<Record<RetentionField, string> | null>(null)
  const [msg, setMsg] = useState<{ tone: 'verify' | 'alarm'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const toText = (d: RetentionDays) => Object.fromEntries(RETENTION_FIELDS.map(k => [k, d[k] === null ? '' : String(d[k])])) as Record<RetentionField, string>
  const load = useCallback(async () => {
    const r = await api.retention()
    if (r.ok) setDays(toText(r.data.days))
  }, [api])
  useEffect(() => { void load() }, [load])
  if (!days) return null

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    const body = Object.fromEntries(RETENTION_FIELDS.map(k => [k, days[k].trim() ? Number(days[k]) : null])) as Partial<RetentionDays>
    const r = await api.saveRetention(body)
    setBusy(false)
    if (!r.ok) { setMsg({ tone: 'alarm', text: r.err.error }); return }
    setDays(toText(r.data.days))
    setMsg({ tone: 'verify', text: 'Saved. The nightly pass removes what is older than this.' })
  }

  return (
    <form className="grid gap-3 sm:grid-cols-5" onSubmit={e => { void save(e) }}>
      {RETENTION_FIELDS.map(k => (
        <Field key={k} label={RETENTION_LABEL[k]} hint="Days; empty keeps it forever">
          <Input inputMode="numeric" value={days[k]} onChange={e => setDays(d => (d ? { ...d, [k]: e.target.value } : d))} placeholder="forever" />
        </Field>
      ))}
      <div className="sm:col-span-5 flex items-center gap-3">
        <Button type="submit" size="sm" loading={busy}>Save how long memory is kept</Button>
      </div>
      {msg && <Alert className="sm:col-span-5" tone={msg.tone}>{msg.text}</Alert>}
    </form>
  )
}

export function PrivacyCard({ api, workspace }: { api: CallsApi; workspace: string }) {
  return (
    <Card>
      <CardHeader title="Forget and keep" />
      <CardBody>
        <p className="mb-3 text-sm text-fg-2">
          Forgetting really removes the words from memory and its backups within 30 days. Check first: it shows what would go.
        </p>
        <div className="grid gap-6 sm:grid-cols-2">
          <ForgetForm api={api} workspace={workspace} kind="person" />
          <ForgetForm api={api} workspace={workspace} kind="company" />
        </div>
        <h3 className="mb-2 mt-6 text-sm font-semibold text-fg-1">How long memory is kept</h3>
        <RetentionForm api={api} />
      </CardBody>
    </Card>
  )
}
