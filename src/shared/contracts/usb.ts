/** OS inventory only. No device handles, instance IDs or persistent serial numbers. */
export interface UsbDriverInfo { name?: string; provider?: string; version?: string; inf?: string }
export interface UsbInterfaceInfo {
  interfaceNumber?: number
  alternateSetting?: number
  interfaceClass?: number
  interfaceSubclass?: number
  interfaceProtocol?: number
  name?: string
  osClass?: string
  driver?: UsbDriverInfo
  serialPorts: string[]
  /** Windows may report a function/collection rather than every USB interface. */
  kind: 'interface' | 'function'
}
export interface UsbDeviceInfo {
  name?: string
  manufacturer?: string
  vendorId?: string
  productId?: string
  revision?: string
  deviceClass?: number
  deviceSubclass?: number
  deviceProtocol?: number
  busNumber?: number
  deviceAddress?: number
  classification: 'composite' | 'hub' | 'device'
  source: 'windows-pnp' | 'linux-sysfs' | 'macos-ioreg'
  driver?: UsbDriverInfo
  interfaces: UsbInterfaceInfo[]
  serialPorts: string[]
}
export interface UsbDevice extends UsbDeviceInfo { deviceKey: string }
export interface UsbSnapshot {
  devices: UsbDevice[]
  status: 'ok' | 'partial' | 'error' | 'unsupported'
  stale: boolean
  message?: string
  completedAt?: string
}
