import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
export default defineConfig({ plugins: [react()], test: { environment: 'jsdom', pool: 'threads', maxWorkers: 1, isolate: false, testTimeout: 30000, include: ['src/**/*.test.ts', 'src/**/*.test.tsx'] } })
