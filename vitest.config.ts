import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
export default defineConfig({
  plugins: [react()],
  test: {
    // Main-process services and shared protocol logic need Node, not a browser.
    // jsdom's cold import is expensive on Windows; only renderer tests opt in
    // with @vitest-environment jsdom. Keep one worker and the existing limits.
    environment: 'node',
    pool: 'threads',
    maxWorkers: 1,
    isolate: false,
    testTimeout: 30000,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
  },
})
