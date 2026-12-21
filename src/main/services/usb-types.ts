import type { UsbDeviceInfo, UsbSnapshot } from '../../shared/contracts/usb'

/** Private OS topology; never serialize it into IPC, logs or local storage. */
export interface UsbInventoryNode {
  id: string
  parentId?: string
  kind: 'device' | 'interface' | 'function'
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
  interfaceNumber?: number
  alternateSetting?: number
  interfaceClass?: number
  interfaceSubclass?: number
  interfaceProtocol?: number
  osClass?: string
  driver?: import('../../shared/contracts/usb').UsbDriverInfo
  composite?: boolean
  serialPorts?: string[]
}
export interface UsbInventory {
  source: UsbDeviceInfo['source']
  status: UsbSnapshot['status']
  nodes: UsbInventoryNode[]
  message?: string
}
export interface UsbObservation {
  instanceId: string
  device: UsbDeviceInfo
  /** Private exact OS identities, not descriptor/name heuristics. Never enter IPC. */
  interfaceInstances?: Array<{ instanceId: string; info: import('../../shared/contracts/usb').UsbInterfaceInfo }>
}
export interface UsbDiscoveryOutcome {
  status: UsbSnapshot['status']
  observations: UsbObservation[]
  message?: string
  completedAt?: string
}
export type UsbInventoryProvider = (signal?: AbortSignal) => Promise<UsbInventory>
