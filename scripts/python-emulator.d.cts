export interface PythonEmulator {
  port: number
  pid: number
  events: { event: string; command?: string; reply?: string | null; fault?: string; [key: string]: unknown }[]
  stop(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}
export function pythonExecutable(): string
export function startEmulator(options?: { port?: number; args?: string[]; trace?: boolean }): Promise<PythonEmulator>
