import path from 'node:path'
import { defineConfig } from 'vitest/config'

const root = import.meta.dirname

export default defineConfig({
  resolve: {
    alias: {
      '@kreeya/protocol': path.join(root, 'packages/protocol/src/index.ts'),
      '@kreeya/config': path.join(root, 'packages/config/src/index.ts'),
      '@kreeya/control-bus': path.join(root, 'packages/control-bus/src/index.ts'),
      '@kreeya/session-store': path.join(root, 'packages/session-store/src/index.ts'),
      '@kreeya/workspace': path.join(root, 'packages/workspace/src/index.ts'),
      '@kreeya/policy': path.join(root, 'packages/policy/src/index.ts'),
      '@kreeya/sandbox-nono': path.join(root, 'packages/sandbox-nono/src/index.ts'),
      '@kreeya/subagent': path.join(root, 'packages/subagent/src/index.ts'),
      '@kreeya/fleet': path.join(root, 'packages/fleet/src/index.ts'),
      '@kreeya/workflow-review': path.join(root, 'packages/workflow-review/src/index.ts'),
      '@kreeya/skills': path.join(root, 'packages/skills/src/index.ts'),
      '@kreeya/instructions': path.join(root, 'packages/instructions/src/index.ts'),
      '@kreeya/tools': path.join(root, 'packages/tools/src/index.ts'),
      '@kreeya/browser': path.join(root, 'packages/browser/src/index.ts'),
      '@kreeya/llm': path.join(root, 'packages/llm/src/index.ts'),
      '@kreeya/classifier-daemon': path.join(root, 'packages/classifier-daemon/src/index.ts'),
      '@kreeya/daemon': path.join(root, 'packages/daemon/src/index.ts'),
      '@kreeya/cli': path.join(root, 'packages/cli/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['packages/**/*.test.ts', 'test/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
