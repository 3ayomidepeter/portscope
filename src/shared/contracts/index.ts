export type Action = 'connect' | 'disconnect' | 'drop' | 'PING' | 'VERSION'
export type Status = 'Offline' | 'Connected' | 'Connection lost'
export interface DeviceResult { status: Status; version: string; reply: string }
export interface PortInfo { path: string; manufacturer?: string; vendorId?: string; productId?: string; friendlyName?: string }
export interface SimulationSettings { latencyMs: number; fragment: boolean; combined: boolean; timeout: boolean; disconnect: boolean; failConnect: boolean; lineEnding: 'none' | 'lf' | 'cr' | 'crlf' }
export interface PortScopeAPI { send(action: Action): Promise<DeviceResult>; command(input: string): Promise<DeviceResult>; configureSimulator?(settings: SimulationSettings): Promise<void>; onSimulatorState?(listener: (state: import('./transport').ConnectionState) => void): () => void; listPorts(): Promise<PortInfo[]>; updates?: import('./updates').UpdateAPI }
export const actions: readonly Action[] = ['connect', 'disconnect', 'drop', 'PING', 'VERSION']
