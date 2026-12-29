import base from './vitest.config'
import { mergeConfig, defineConfig } from 'vitest/config'

export default mergeConfig(
  base,
  defineConfig({
    resolve: {
      alias: {
        'node-pty': '/tmp/stub-node-pty.cjs',
      },
    },
  }),
)
