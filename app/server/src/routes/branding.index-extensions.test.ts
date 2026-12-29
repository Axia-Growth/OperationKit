/**
 * obj 904847: the app shell carries optional install-extension head tags
 * (lib/server-extensions.ts) only when an extension registered some; with none
 * the shell is exactly as before.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import { renderBrandedIndex } from './branding.js'
import { __resetServerExtensions, loadServerExtensions } from '../lib/server-extensions.js'

const SHELL = fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', '..', 'client', 'index.html'), 'utf8')
const ENV = { OK_BRAND_NAME: 'Northwind' } as NodeJS.ProcessEnv

afterEach(() => __resetServerExtensions())

describe('renderBrandedIndex — install extensions', () => {
  it('adds nothing when no extension is loaded', () => {
    const out = renderBrandedIndex(SHELL, ENV)
    expect(out).not.toContain('install-extensions')
  })

  it('adds extension tags inside <head>, once, even when rendered twice', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-brand-'))
    try {
      fs.mkdirSync(path.join(dir, 'demo'))
      fs.writeFileSync(path.join(dir, 'demo', 'index.ts'), `
        export default { name: 'demo', setup(ctx: any) { ctx.addIndexHead(() => '<script src="/ext/demo.js" defer></script>') } }
      `)
      await loadServerExtensions(express.Router(), dir)
      const once = renderBrandedIndex(SHELL, ENV)
      const twice = renderBrandedIndex(once, ENV)
      for (const out of [once, twice]) {
        expect(out.split('/ext/demo.js').length - 1).toBe(1)
        expect(out.indexOf('/ext/demo.js')).toBeLessThan(out.indexOf('</head>'))
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
