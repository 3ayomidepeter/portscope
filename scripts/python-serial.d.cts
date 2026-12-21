export interface SerialFixtureEvent { event: string; [key: string]: unknown }
export interface SerialFixture {
  readonly path: string
  readonly emulatorPath: string
  readonly pid: number
  readonly events: SerialFixtureEvent[]
  reset(): Promise<SerialFixtureEvent>
  stop(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  terminate(): boolean
  diagnostics(): { pid: number; path: string; emulatorPath: string; events: SerialFixtureEvent[]; stderr: string }
}
export function startSerialFixture(options?: { args?: string[] }): Promise<SerialFixture>
export function assertOwnedEndpoint(fixture: SerialFixture, endpoint: string): void
