import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import { __resetServerExtensions, indexHeadExtras, loadServerExtensions } from './server-extensions.js'

const tmp: string[] = []
function dir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-'))
  tmp.push(d)
  return d
}

afterEach(() => {
  __resetServerExtensions()
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('loadServerExtensions (obj 904847)', () => {
  it('loads nothing and adds no head markup when the folder is missing', async () => {
    const names = await loadServerExtensions(express.Router(), path.join(os.tmpdir(), 'no-such-ext-dir-904847'))
    expect(names).toEqual([])
    expect(indexHeadExtras()).toBe('')
  })

  it('loads nothing from an empty folder or a folder with no index file', async () => {
    const d = dir()
    fs.mkdirSync(path.join(d, 'empty'))
    fs.writeFileSync(path.join(d, 'README.md'), 'notes')
    expect(await loadServerExtensions(express.Router(), d)).toEqual([])
    expect(indexHeadExtras()).toBe('')
  })

  it('runs an extension setup and collects its head markup', async () => {
    const d = dir()
    fs.mkdirSync(path.join(d, 'demo'))
    fs.writeFileSync(path.join(d, 'demo', 'index.ts'), `
      export default { name: 'demo', setup(ctx: any) {
        ctx.addIndexHead(() => '<meta name="demo" content="1" />')
        ctx.addIndexHead(() => '')
      } }
    `)
    expect(await loadServerExtensions(express.Router(), d)).toEqual(['demo'])
    expect(indexHeadExtras()).toBe('<meta name="demo" content="1" />')
  })

  it('skips a module that is not an extension and one whose setup throws', async () => {
    const d = dir()
    fs.mkdirSync(path.join(d, 'bad'))
    fs.writeFileSync(path.join(d, 'bad', 'index.ts'), 'export default 42')
    fs.mkdirSync(path.join(d, 'throws'))
    fs.writeFileSync(path.join(d, 'throws', 'index.ts'), `export default { name: 'x', setup() { throw new Error('boom') } }`)
    expect(await loadServerExtensions(express.Router(), d)).toEqual([])
  })

  it('a head provider that throws is ignored', async () => {
    const d = dir()
    fs.mkdirSync(path.join(d, 'h'))
    fs.writeFileSync(path.join(d, 'h', 'index.ts'), `
      export default { name: 'h', setup(ctx: any) {
        ctx.addIndexHead(() => { throw new Error('nope') })
        ctx.addIndexHead(() => '<meta name="ok" />')
      } }
    `)
    await loadServerExtensions(express.Router(), d)
    expect(indexHeadExtras()).toBe('<meta name="ok" />')
  })
})
