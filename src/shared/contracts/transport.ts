export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'disconnecting' | 'lost' | 'error'
export type Parity = 'none' | 'even' | 'odd' | 'mark' | 'space'
export type LineEnding = 'none' | 'lf' | 'cr' | 'crlf'
export interface ConnectionConfig { path: string; baudRate: number; dataBits: 5 | 6 | 7 | 8; stopBits: 1 | 2; parity: Parity; flowControl: 'none' | 'rtscts' | 'xonxoff'; lineEnding: LineEnding; timeoutMs: number }
export interface DeviceInformation { name: string; transport: 'simulator' | 'serial' | 'mock' | 'tcp'; path?: string }
export type TransportEvent = { type: 'data'; data: Uint8Array } | { type: 'state'; state: ConnectionState } | { type: 'error'; message: string }
export interface Transport { readonly state: ConnectionState; connect(config: ConnectionConfig): Promise<void>; write(data: Uint8Array): Promise<void>; disconnect(): Promise<void>; subscribe(listener: (event: TransportEvent) => void): () => void }
export function validateConfig(value: ConnectionConfig): string[] {
  const errors: string[] = []
  if (typeof value.path !== 'string' || !value.path.trim() || value.path.length > 512) errors.push('Port is required')
  if (!Number.isInteger(value.baudRate) || value.baudRate < 50 || value.baudRate > 4000000) errors.push('Baud rate must be between 50 and 4000000')
  if (![5, 6, 7, 8].includes(value.dataBits)) errors.push('Invalid data bits')
  if (![1, 2].includes(value.stopBits)) errors.push('Invalid stop bits')
  if (!['none', 'even', 'odd', 'mark', 'space'].includes(value.parity)) errors.push('Invalid parity')
  if (!['none', 'rtscts', 'xonxoff'].includes(value.flowControl)) errors.push('Invalid flow control')
  if (!['none', 'lf', 'cr', 'crlf'].includes(value.lineEnding)) errors.push('Invalid line ending')
  if (!Number.isInteger(value.timeoutMs) || value.timeoutMs < 100 || value.timeoutMs > 60000) errors.push('Timeout must be between 100 and 60000 ms')
  return errors
}
