export type Action = 'connect' | 'disconnect' | 'drop' | 'PING' | 'VERSION'
export type Status = 'Offline' | 'Connected' | 'Connection lost'
export interface DeviceResult { status: Status; version: string; reply: string }
export type DiscoverySource = 'serialport' | 'win32-serialport' | 'win32-potsmodem'
export type DeviceCategory = 'serial' | 'usb-modem' | 'management' | 'unknown'
export type DiscoveryTransport = 'serial' | 'usb' | 'unknown'
export type MetadataField = 'friendlyName' | 'manufacturer' | 'vendorId' | 'productId' | 'category' | 'status' | 'transport'
export interface MetadataConflict { field: MetadataField; values: { source: DiscoverySource; value: string }[] }
export interface PortInfo {
  path: string
  manufacturer?: string
  vendorId?: string
  productId?: string
  friendlyName?: string
  category?: DeviceCategory
  sources?: DiscoverySource[]
  /** OS-reported device status, never a claim that the port can be opened. */
  status?: string
  transport?: DiscoveryTransport
  conflicts?: MetadataConflict[]
}
export interface DiscoveredPort extends PortInfo { category: DeviceCategory; sources: DiscoverySource[]; transport: DiscoveryTransport }
export interface DiscoveryProviderStatus { source: DiscoverySource; status: 'ok' | 'error' | 'timeout'; message?: string }
export interface DiscoveryResult { ports: DiscoveredPort[]; providers: DiscoveryProviderStatus[]; completedAt: string; partial: boolean }
export interface MonitoredPort extends DiscoveredPort { /** Opaque, process-local key; not a hardware identifier. */ deviceKey: string }
export interface HardwareEvent {
  id: number
  type: 'detected' | 'removed' | 'reconnected' | 'updated' | 'discovery-failed'
  time: string
  path?: string
  previousPath?: string
  scope?: 'usb'
}
export interface DeviceSnapshot extends DiscoveryResult {
  revision: number
  ports: MonitoredPort[]
  monitoring: 'native' | 'polling'
  stalePaths: string[]
  events: HardwareEvent[]
  error?: string
  usb?: import('./usb').UsbSnapshot
}
export interface SimulationSettings { latencyMs: number; fragment: boolean; combined: boolean; timeout: boolean; disconnect: boolean; failConnect: boolean; lineEnding: 'none' | 'lf' | 'cr' | 'crlf' }
export interface PortScopeAPI { send(action: Action): Promise<DeviceResult>; command(input: string): Promise<DeviceResult>; configureSimulator?(settings: SimulationSettings): Promise<void>; onSimulatorState?(listener: (state: import('./transport').ConnectionState) => void): () => void; listPorts(): Promise<PortInfo[]>; discoverPorts?(): Promise<DiscoveryResult>; getDeviceSnapshot?(): Promise<DeviceSnapshot>; onDevicesChanged?(listener: (snapshot: DeviceSnapshot) => void): () => void; updates?: import('./updates').UpdateAPI; externalEmulator?: import('./emulator').ExternalEmulatorAPI; firmware?: import('./firmware').FirmwareAPI }
export const actions: readonly Action[] = ['connect', 'disconnect', 'drop', 'PING', 'VERSION']
