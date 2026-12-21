import type { UsbDeviceInfo, UsbDriverInfo, UsbInterfaceInfo } from '../../shared/contracts/usb'
import type { UsbDiscoveryOutcome, UsbInventory, UsbInventoryNode, UsbInventoryProvider } from './usb-types'
import { createUsbInventoryProvider } from './usb-inventory'
import { normalizePortPath } from './device-discovery'

export interface SerialUsbEvidence { path: string; instanceId: string }
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim().slice(0, 256) : undefined
const integer = (value: unknown, max: number): number | undefined => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : undefined
const hex = (value: unknown): string | undefined => typeof value === 'string' && /^[a-f\d]{4}$/i.test(value) ? value.toUpperCase() : undefined
function identity(value: unknown, windows: boolean): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\x00-\x1f]/.test(value)) return undefined
  return windows ? value.trim().toUpperCase() : value.trim()
}
function driver(value: UsbDriverInfo | undefined): UsbDriverInfo | undefined {
  if (!value || typeof value !== 'object') return undefined
  const fields = Object.fromEntries(['name', 'provider', 'version', 'inf'].flatMap(key => {
    const entry = text(value[key as keyof UsbDriverInfo]); return entry ? [[key, entry]] : []
  }))
  return Object.keys(fields).length ? fields : undefined
}
function fields(node: UsbInventoryNode) {
  return {
    name: text(node.name), manufacturer: text(node.manufacturer), vendorId: hex(node.vendorId), productId: hex(node.productId), revision: hex(node.revision),
    deviceClass: integer(node.deviceClass, 255), deviceSubclass: integer(node.deviceSubclass, 255), deviceProtocol: integer(node.deviceProtocol, 255),
    busNumber: integer(node.busNumber, 0xffffffff), deviceAddress: integer(node.deviceAddress, 127), driver: driver(node.driver),
  }
}
function compact<T extends object>(value: T): T { return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T }

/** Exact private OS ancestry, never a VID/PID/name heuristic. */
export function normalizeUsbInventory(inventory: UsbInventory, serial: readonly SerialUsbEvidence[] = []): UsbDiscoveryOutcome {
  if (!['windows-pnp', 'linux-sysfs', 'macos-ioreg'].includes(inventory.source) || !['ok', 'partial', 'error', 'unsupported'].includes(inventory.status)) throw Error('Invalid USB inventory source/status')
  const windows = inventory.source === 'windows-pnp', platform = windows ? 'win32' : inventory.source === 'linux-sysfs' ? 'linux' : 'darwin'
  if (!Array.isArray(inventory.nodes) || inventory.nodes.length > 4096) throw Error('Invalid USB inventory')
  const nodes = new Map<string, UsbInventoryNode>(), rejected = new Set<string>()
  let incomplete = inventory.status === 'partial'
  for (const row of inventory.nodes) {
    if (!row || typeof row !== 'object') { incomplete = true; continue }
    const id = identity(row.id, windows), parentId = identity(row.parentId, windows)
    if (!id || !['device', 'interface', 'function'].includes(row.kind) || rejected.has(id)) { incomplete = true; continue }
    const previous = nodes.get(id)
    if (previous && ((previous.parentId && parentId && previous.parentId !== parentId) || previous.kind !== row.kind)) {
      nodes.delete(id); rejected.add(id); incomplete = true; continue
    }
    const observed: UsbInventoryNode = compact({ ...fields(row), id, parentId, kind: row.kind,
      interfaceNumber: integer(row.interfaceNumber, 255), alternateSetting: integer(row.alternateSetting, 255), interfaceClass: integer(row.interfaceClass, 255),
      interfaceSubclass: integer(row.interfaceSubclass, 255), interfaceProtocol: integer(row.interfaceProtocol, 255), osClass: text(row.osClass), composite: row.composite === true ? true : undefined,
      serialPorts: Array.isArray(row.serialPorts) ? [...new Set(row.serialPorts.flatMap(path => { const value = normalizePortPath(path, platform); return value ? [value] : [] }))].sort() : [],
    })
    if (!previous) nodes.set(id, observed)
    else {
      // Missing fields never erase available evidence. Conflicting duplicate
      // metadata is partial and chooses a deterministic observed value.
      const merged: Record<string, unknown> = { ...previous }
      for (const [field, value] of Object.entries(observed)) {
        if (field === 'serialPorts') { merged[field] = [...new Set([...(previous.serialPorts ?? []), ...observed.serialPorts!])].sort(); continue }
        if (field === 'driver') {
          const mergedDriver: Record<string, string> = { ...previous.driver }
          for (const [name, detail] of Object.entries(value as UsbDriverInfo)) {
            if (mergedDriver[name] && mergedDriver[name] !== detail) { incomplete = true; mergedDriver[name] = [mergedDriver[name], detail].sort()[0] }
            else mergedDriver[name] = detail
          }
          merged[field] = mergedDriver; continue
        }
        if (merged[field] !== undefined && merged[field] !== value) { incomplete = true; merged[field] = [merged[field], value].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))[0] }
        else merged[field] = value
      }
      nodes.set(id, merged as unknown as UsbInventoryNode)
    }
  }
  // Stop at the nearest physical USB device, so devices behind a hub remain separate.
  function owner(start: string): UsbInventoryNode | undefined {
    let current = nodes.get(start)
    const seen = new Set<string>()
    for (let depth = 0; current && depth < 64; depth++) {
      if (seen.has(current.id)) return undefined
      seen.add(current.id)
      if (current.kind === 'device') return current
      current = current.parentId ? nodes.get(current.parentId) : undefined
    }
    return undefined
  }
  const links = new Map<string, Set<string>>()
  const addLink = (id: string, path: unknown) => {
    const normalized = normalizePortPath(path, platform)
    if (normalized) { const paths = links.get(id) ?? new Set<string>(); paths.add(normalized); links.set(id, paths) }
  }
  for (const row of nodes.values()) for (const path of row.serialPorts ?? []) addLink(row.id, path)
  for (const evidence of serial) {
    const id = identity(evidence.instanceId, windows)
    if (id && nodes.has(id)) addLink(id, evidence.path)
  }
  const devices = new Map<string, { node: UsbInventoryNode; device: UsbDeviceInfo; interfaces: Map<string, UsbInterfaceInfo> }>()
  for (const node of nodes.values()) if (node.kind === 'device') {
    devices.set(node.id, { node, interfaces: new Map(), device: compact({ ...fields(node), source: inventory.source,
      classification: node.deviceClass === 9 ? 'hub' : node.composite ? 'composite' : 'device', interfaces: [], serialPorts: [],
    }) })
  }
  for (const node of nodes.values()) {
    const root = owner(node.id), target = root ? devices.get(root.id) : undefined
    if (!target) { if (node.kind !== 'device') incomplete = true; continue }
    for (const path of links.get(node.id) ?? []) target.device.serialPorts.push(path)
    if (node.kind === 'device') continue
    const entry: UsbInterfaceInfo = compact({ kind: node.kind, interfaceNumber: integer(node.interfaceNumber, 255), alternateSetting: integer(node.alternateSetting, 255),
      interfaceClass: integer(node.interfaceClass, 255), interfaceSubclass: integer(node.interfaceSubclass, 255), interfaceProtocol: integer(node.interfaceProtocol, 255),
      name: text(node.name), osClass: text(node.osClass), driver: driver(node.driver), serialPorts: [...(links.get(node.id) ?? [])].sort(),
    })
    target.interfaces.set(node.id, entry)
  }
  // A serial devnode may sit below an interface/function. Add its port to that
  // ancestor's row as well as the physical parent, without manufacturing a row.
  for (const [start, paths] of links) {
    let node = nodes.get(start)
    const seen = new Set<string>()
    for (let depth = 0; node && node.kind !== 'device' && depth < 64 && !seen.has(node.id); depth++) {
      seen.add(node.id)
      const root = owner(node.id), target = root ? devices.get(root.id) : undefined
      const row = target?.interfaces.get(node.id)
      if (row) row.serialPorts = [...new Set([...row.serialPorts, ...paths])].sort()
      node = node.parentId ? nodes.get(node.parentId) : undefined
    }
  }
  const observations = [...devices].map(([id, { device, interfaces }]) => {
    device.interfaces = [...interfaces.values()].sort((a, b) => (a.interfaceNumber ?? 256) - (b.interfaceNumber ?? 256) || (a.alternateSetting ?? 0) - (b.alternateSetting ?? 0) || JSON.stringify(a).localeCompare(JSON.stringify(b)))
    device.serialPorts = [...new Set(device.serialPorts)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    return { instanceId: `${inventory.source}:${id}`, device,
      interfaceInstances: [...interfaces].map(([instanceId, info]) => ({ instanceId: `${inventory.source}:${instanceId}`, info }))
        .sort((a, b) => a.instanceId.localeCompare(b.instanceId)),
    }
  }).sort((a, b) => a.instanceId.localeCompare(b.instanceId))
  return { status: inventory.status === 'ok' && incomplete ? 'partial' : inventory.status, observations,
    ...(inventory.message ? { message: inventory.message } : incomplete ? { message: 'Some USB functions could not be mapped from available OS relationships.' } : {}),
  }
}

interface UsbDiscoveryOptions { provider?: UsbInventoryProvider; platform?: NodeJS.Platform; timeoutMs?: number; now?: () => Date }
export function createUsbDiscovery(options: UsbDiscoveryOptions = {}) {
  const provider = options.provider ?? createUsbInventoryProvider({ platform: options.platform })
  const timeoutMs = options.timeoutMs ?? 15000
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw Error('Invalid USB discovery timeout')
  let pending: Promise<UsbDiscoveryOutcome> | undefined, activeInventory: Promise<UsbInventory> | undefined, controller: AbortController | undefined, disposed = false
  function discover(serial: Promise<readonly SerialUsbEvidence[]> = Promise.resolve([])): Promise<UsbDiscoveryOutcome> {
    if (disposed) return Promise.reject(Error('USB discovery disposed'))
    if (pending) return pending
    const current = new AbortController(); controller = current
    let timer: ReturnType<typeof setTimeout> | undefined, cancel!: () => void
    const cancelled = new Promise<never>((_, reject) => { cancel = () => reject(Error('USB discovery cancelled')); current.signal.addEventListener('abort', cancel, { once: true }); timer = setTimeout(() => current.abort(), timeoutMs) })
    const inventory = activeInventory ? Promise.reject(Error('Previous USB inventory is still finishing'))
      : (activeInventory = Promise.resolve().then(() => provider(current.signal)).finally(() => { activeInventory = undefined }))
    pending = Promise.race([Promise.all([inventory, serial]), cancelled]).then(([data, links]) => {
      if (disposed || current.signal.aborted) throw Error('USB discovery cancelled')
      const result = normalizeUsbInventory(data, links)
      return { ...result, ...(['ok', 'partial'].includes(result.status) ? { completedAt: (options.now?.() ?? new Date()).toISOString() } : {}) }
    }).catch((): UsbDiscoveryOutcome => ({ status: 'error', observations: [], message: 'USB inventory unavailable or timed out. Previous observations are unverified; refresh to retry.' }))
      .finally(() => { clearTimeout(timer); current.signal.removeEventListener('abort', cancel); current.abort(); if (controller === current) controller = undefined; pending = undefined })
    return pending
  }
  return { discover, dispose() { disposed = true; controller?.abort() } }
}
