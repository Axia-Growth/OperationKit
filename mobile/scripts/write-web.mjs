#!/usr/bin/env node
/**
 * Write www/start-url.js before `cap sync` (obj 902334): the offline page's Retry
 * button goes back to the same start URL the shell opens. Generated, not committed.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { shellConfig } = require('./shell-config.cjs')
const here = path.dirname(fileURLToPath(import.meta.url))
const cfg = shellConfig(process.env)
const out = path.join(here, '..', 'www', 'start-url.js')
fs.writeFileSync(out, `window.OK_START_URL = ${JSON.stringify(cfg.server.url)};\n`)
console.log(`shell opens ${cfg.server.url} (allowed hosts: ${cfg.server.allowNavigation.join(', ')})`)
