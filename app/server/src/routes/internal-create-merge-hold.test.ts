// obj 904725 (loop L-47) — POST /api/internal/objectives accepts merge_hold.
//
// Proved here over the real express route:
//   - merge_hold: true is stored (objectives.merge_hold) and audited (merge_hold_audit)
//   - absent / false = no hold, as before (byte-identical to every existing caller)
//   - the card read-back (mapObjective) shows merge_hold: true
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import express from 'express'

const TMP_DB = path.join(os.tmpdir(), `cc-create-merge-hold-test-${process.pid}-${Date.now()}.db`)
process.env.DB_PATH = TMP_DB

vi.mock('node-pty', () => ({ spawn: vi.fn(), default: { spawn: vi.fn() } }))

const { initDb, getDb } = await import('../db/index.js')
const { default: internalRouter } = await import('./internal.js')
const { mapObjective } = await import('../services/objectives-helpers.js')

let server: http.Server
let baseUrl: string

async function create(items: unknown[]) {
  const res = await fetch(`${baseUrl}/api/internal/objectives`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(items),
  })
  return { status: res.status, json: (await res.json()) as Record<string, unknown> }
}

beforeAll(async () => {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
  initDb()
  const app = express()
  app.use(express.json())
  app.use('/api/internal', internalRouter)
  server = http.createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  try { getDb().close() } catch { /* ignore */ }
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB)
})

describe('POST /api/internal/objectives merge_hold', () => {
  it('merge_hold: true is stored, audited, and read back on GET /:id', async () => {
    const r = await create([{ title: 'PR only card', description: 'no merge, no deploy', workspace: 'operationkit', merge_hold: true }])
    expect(r.status).toBe(201)
    const id = (r.json.objectives as Array<{ id: number }>)[0].id
    const row = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Record<string, unknown>
    expect(!!row.merge_hold).toBe(true)
    expect(row.merge_hold_set_by).toBe('api')
    const audit = getDb().prepare('SELECT * FROM merge_hold_audit WHERE objective_id = ?').all(id) as Array<Record<string, unknown>>
    expect(audit).toMatchObject([{ action: 'set', actor_kind: 'api' }])
    // The card read-back (GET /:id, mapObjective) shows merge_hold: true.
    expect(mapObjective(row as never).merge_hold).toBe(true)
  })

  it('absent merge_hold stays unheld, same as every other caller before this change', async () => {
    const r = await create([{ title: 'ordinary card', description: 'normal work', workspace: 'operationkit' }])
    expect(r.status).toBe(201)
    const id = (r.json.objectives as Array<{ id: number }>)[0].id
    const row = getDb().prepare('SELECT * FROM objectives WHERE id = ?').get(id) as Record<string, unknown>
    expect(!!row.merge_hold).toBe(false)
    expect(mapObjective(row as never).merge_hold).toBe(false)
  })
})
