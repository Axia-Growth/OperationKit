import { describe, it, expect } from 'vitest'
import { parseModelJson, parseModelJsonObject, parseModelJsonObjects } from './model-json.js'

describe('parseModelJson', () => {
  it('parses bare JSON values, fenced JSON, and JSON in prose', () => {
    expect(parseModelJson('{"a":1}')).toEqual({ a: 1 })
    expect(parseModelJson('```json\n{"a": [1, 2]}\n```')).toEqual({ a: [1, 2] })
    expect(parseModelJson('Here you go: {"a": "}"} hope that helps')).toEqual({ a: '}' })
    expect(parseModelJson('"just a string"')).toBe('just a string')
    expect(parseModelJson('Result: [1, 2, 3] done')).toEqual([1, 2, 3])
  })

  it('returns undefined when empty or unparseable', () => {
    expect(parseModelJson('')).toBeUndefined()
    expect(parseModelJson(null)).toBeUndefined()
    expect(parseModelJson(undefined)).toBeUndefined()
    expect(parseModelJson('no json here')).toBeUndefined()
    expect(parseModelJson('{broken')).toBeUndefined()
  })

  it('supports trailing commas only when allowTrailingCommas is enabled', () => {
    expect(parseModelJson('{"a": 1,}')).toBeUndefined()
    expect(parseModelJson('{"a": 1,}', { allowTrailingCommas: true })).toEqual({ a: 1 })
    expect(parseModelJson('```json\n{"items": ["x",],}\n```', { allowTrailingCommas: true })).toEqual({ items: ['x'] })
  })
})

describe('parseModelJsonObject', () => {
  it('returns the first plain object and ignores non-object JSON', () => {
    expect(parseModelJsonObject('[1, 2, 3]')).toBeNull()
    expect(parseModelJsonObject('"hello"')).toBeNull()
    expect(parseModelJsonObject('Step [1]: {"ok": true, "msg": "brace } inside"}')).toEqual({
      ok: true,
      msg: 'brace } inside',
    })
    expect(parseModelJsonObject('```json\n{"kind":"fyi","summary":"done"}\n```')).toEqual({
      kind: 'fyi',
      summary: 'done',
    })
  })

  it('skips broken braces before a valid object', () => {
    expect(parseModelJsonObject('note {not json} then {"a": 42}')).toEqual({ a: 42 })
  })
})

describe('parseModelJsonObjects', () => {
  it('returns all balanced JSON objects so callers can pick by shape', () => {
    const reply = 'First {"meta": 1} and then {"entities": [{"name": "Acme"}]}'
    const objs = parseModelJsonObjects(reply)
    expect(objs).toEqual([{ meta: 1 }, { entities: [{ name: 'Acme' }] }])
  })

  it('returns empty array when no object parses', () => {
    expect(parseModelJsonObjects('plain prose')).toEqual([])
    expect(parseModelJsonObjects('[1, 2]')).toEqual([])
  })
})
