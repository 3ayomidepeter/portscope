export type Action = 'connect' | 'disconnect' | 'drop' | 'PING' | 'VERSION'
export type Status = 'Offline' | 'Connected' | 'Connection lost'
export interface DeviceResult { status: Status; version: string; reply: string }
export interface PortInfo { path: string; manufacturer?: string; vendorId?: string; productId?: string; friendlyName?: string }
export interface PortScopeAPI { send(action: Action): Promise<DeviceResult>; listPorts(): Promise<PortInfo[]> }
export const actions: readonly Action[] = ['connect', 'disconnect', 'drop', 'PING', 'VERSION']
