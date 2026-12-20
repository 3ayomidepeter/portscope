import { afterAll } from 'vitest'
import { builtinEnvironments } from 'vitest/runtime'

// Use Vitest's complete jsdom environment, including globals and error handling.
// setupFiles execute after worker acknowledgement but before test imports, so a
// cold jsdom dependency graph cannot consume the worker's startup watchdog.
// Renderer files use isolated workers to keep Testing Library's cached document
// references separate when this environment is torn down.
const environment = await builtinEnvironments.jsdom.setup(globalThis, {})
afterAll(async () => {
  await environment.teardown(globalThis)
})
