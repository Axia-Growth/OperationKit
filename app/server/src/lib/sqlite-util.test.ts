import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { tableExists, sqlTime } from './sqlite-util.js'

describe('tableExists', () => {
  it('detects existing and missing tables', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY)')
    db.exec('CREATE VIEW items_v AS SELECT id FROM items')

    expect(tableExists(db, 'items')).toBe(true)
    expect(tableExists(db, 'missing')).toBe(false)
    expect(tableExists(db, 'items_v')).toBe(false)
    expect(tableExists(db, 'items_v', { includeViews: true })).toBe(true)

    db.close()
    expect(tableExists(db, 'items')).toBe(false)
  })
})

describe('sqlTime', () => {
  it('formats Date and epoch-ms in SQLite UTC format', () => {
    const d = new Date('2026-12-06T23:34:35.678Z')
    expect(sqlTime(d)).toBe('2026-12-06 23:34:35')
    expect(sqlTime(d.getTime())).toBe('2026-12-06 23:34:35')
  })

  it('defaults to current time in YYYY-MM-DD HH:MM:SS format', () => {
    expect(sqlTime()).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  })
})
