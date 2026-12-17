// obj 904177 — easier updates and plain failures for self-hosters. Runs
// install/test/update-check-test.sh in the unit gate (no workflow change):
// update.sh --check lists what is new and changes nothing, update.sh finds
// client.conf by itself, every install/update stop ends with a "where it stopped,
// what next" box, ok_update_source never passes on a token, and UPDATE_CHECK /
// UPDATE_BRANCH are validated. Skipped where bash or git is missing.
import { describe, it, expect } from 'vitest'
import { spawnSync } from 'child_process'
import path from 'path'
import { fileURLToPath } from 'url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const SCRIPT = path.join(REPO, 'install/test/update-check-test.sh')
const haveTools = ['bash', 'git'].every((t) => spawnSync(t, ['--version']).status === 0)

describe.skipIf(!haveTools)('install/test/update-check-test.sh', () => {
  it('update --check, the default config, the failure box and the update source all pass', () => {
    const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8', timeout: 120_000 })
    const out = `${r.stdout}\n${r.stderr}`
    expect(out).toContain('update-check-test: all passed')
    expect(out).not.toMatch(/^\s*FAIL /m)
    expect(r.status).toBe(0)
  }, 150_000)
})
