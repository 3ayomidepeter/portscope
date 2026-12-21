import type { ConnectionState } from './transport'

export interface ExternalEmulatorConfig { port: number; timeoutMs: number }
export interface ExternalEmulatorInfo { name: string; id: string; firmware: string; hardware: string; state: string }
export interface ExternalEmulatorSnapshot {
  revision: number
  state: ConnectionState
  port: number
  version: string
  connectedAt?: string
  txBytes: number
  rxBytes: number
  info?: ExternalEmulatorInfo
  error?: string
}
export interface ExternalEmulatorResponse { reply: string; snapshot: ExternalEmulatorSnapshot }
export interface ExternalEmulatorAPI {
  connect(config: ExternalEmulatorConfig): Promise<ExternalEmulatorSnapshot>
  disconnect(): Promise<ExternalEmulatorSnapshot>
  command(input: string): Promise<ExternalEmulatorResponse>
  status(): Promise<ExternalEmulatorSnapshot>
  onState(listener: (snapshot: ExternalEmulatorSnapshot) => void): () => void
}
