import { defineConfig } from 'vitest/config'

// Real subprocess/TCP tests are opt-in and require the documented Python venv.
export default defineConfig({ test: {
  environment: 'node', pool: 'threads', maxWorkers: 1, fileParallelism: false,
  include: ['src/main/services/tcp-python.integration.ts'], testTimeout: 30000, hookTimeout: 30000,
} })
