import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
export default defineConfig({
  plugins: [react()],
  test: {
    // Vitest acknowledges a worker only after its environment has initialized.
    // Keep startup lightweight; renderer setup creates the real jsdom after
    // that acknowledgement and before collecting the React test modules.
    environment: 'node',
    pool: 'threads',
    maxWorkers: 1,
    fileParallelism: false,
    isolate: false,
    testTimeout: 30000,
    projects: [
      { extends: true, test: { name: 'main', include: ['src/**/*.test.ts'] } },
      {
        extends: true,
        test: {
          name: 'renderer',
          include: ['src/**/*.test.tsx'],
          isolate: true,
          setupFiles: ['./scripts/renderer-test-setup.ts'],
        },
      },
    ],
  },
})
