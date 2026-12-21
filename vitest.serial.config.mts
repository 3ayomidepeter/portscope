import { defineConfig } from 'vitest/config'

export default defineConfig({ test: {
  // Native serialport poller callbacks require the fork's main V8 thread.
  environment: 'node', pool: 'forks', maxWorkers: 1, fileParallelism: false, isolate: true,
  include: ['src/main/services/serial-python.integration.ts'], testTimeout: 30000, hookTimeout: 30000,
} })
