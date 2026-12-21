import { afterAll } from 'vitest'
import { builtinEnvironments } from 'vitest/runtime'
import { setImmediate } from 'node:timers/promises'

// Use Vitest's complete jsdom environment, including globals and error handling.
// setupFiles execute after worker acknowledgement but before test imports, so a
// cold jsdom dependency graph cannot consume the worker's startup watchdog.
// Renderer files use isolated workers to keep Testing Library's cached document
// references separate when this environment is torn down.
const environment = await builtinEnvironments.jsdom.setup(globalThis, {})
afterAll(async () => {
  // Testing Library unmounts roots in afterEach, but React's scheduler can still
  // have a passive-effect callback on Node's immediate queue. Drain that work
  // while jsdom still owns `window`; do not hide errors from a late callback.
  const { act } = await import('react')
  await act(async () => { await setImmediate() })
  await environment.teardown(globalThis)
})
