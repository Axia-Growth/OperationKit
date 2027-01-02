// The install/workflow-check.sh rehearsal (obj 901745). Run ONLY through
// install/test/workflow-check-rehearsal.sh, which gives it a private network
// namespace; it is not part of `npm test`.
import { defineConfig } from 'vitest/config'
import base from './vitest.config'

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    include: ['src/scripts/install-workflow-check.rehearsal.ts'],
    maxWorkers: 1,
    testTimeout: 300_000,
    hookTimeout: 120_000,
  },
})
