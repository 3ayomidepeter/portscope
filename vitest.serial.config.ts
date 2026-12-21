import { defineConfig } from 'vitest/config'

export default defineConfig({ test: {
  environment: 'node', pool: 'threads', maxWorkers: 1, fileParallelism: false,
  include: ['src/main/services/serial-python.integration.ts'], testTimeout: 30000, hookTimeout: 30000,
} })
