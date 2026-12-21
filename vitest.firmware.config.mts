import { defineConfig } from 'vitest/config'

// Opt-in real Python subprocess / binary file transfer acceptance tests.
// Keep native-compatible process isolation even when this suite uses TCP.
export default defineConfig({ test: {
  environment: 'node', pool: 'forks', maxWorkers: 1, fileParallelism: false, isolate: true,
  include: ['src/main/services/firmware-python.integration.ts'], testTimeout: 60000, hookTimeout: 30000,
} })
