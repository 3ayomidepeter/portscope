import type { DiscoveredPort, DiscoveryProviderStatus, DiscoveryResult, DiscoverySource, MetadataField, PortInfo } from '../../shared/contracts'
import { createDiscovery } from './discovery'
import { CIM_TIMEOUT_MS, createWindowsCimProvider, type CimRow, type WindowsCimResult } from './windows-cim'
import { cimIdentity, collectNativeIdentity, nativeIdentity, type DeviceIdentity } from './device-identity'

const fields: readonly MetadataField[] = ['friendlyName', 'manufacturer', 'vendorId', 'productId', 'category', 'status', 'transport']
const priority: Record<DiscoverySource, number> = { serialport: 0, 'win32-serialport': 1, 'win32-potsmodem': 2 }
type Observation = { source: DiscoverySource; port: PortInfo }
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim().slice(0, 256) : undefined
const usbId = (value: unknown) => typeof value === 'string' && /^[\da-f]{4}$/i.test(value.trim()) ? value.trim().toUpperCase() : undefined

export function normalizePortPath(value: unknown, platform: string): string | undefined {
  const path = typeof value === 'string' ? value.trim() : ''
  // Never truncate an OS path into a different (apparently valid) device path.
  if (!path || path.length > 4096 || /[\x00-\x1f]/.test(path)) return undefined
  if (platform !== 'win32') return path
  const match = /^(?:\\\\\.\\)?(COM[1-9]\d*)$/i.exec(path)
  return match?.[1].toUpperCase()
}

function category(name: string | undefined): DiscoveredPort['category'] {
  // A descriptive OS name is evidence for a classification, not a vendor-ID database.
  return name && /active management technology|management interface|serial[ -]over[ -]lan/i.test(name) ? 'management' : 'serial'
}

function serialObservation(raw: PortInfo, platform: string): Observation | undefined {
  const path = normalizePortPath(raw?.path, platform)
  if (!path) return undefined
  const friendlyName = text(raw.friendlyName), vendorId = usbId(raw.vendorId), productId = usbId(raw.productId)
  return { source: 'serialport', port: { path, friendlyName, manufacturer: text(raw.manufacturer), vendorId, productId, category: category(friendlyName), transport: vendorId && productId ? 'usb' : 'serial' } }
}

function cimObservation(raw: CimRow, source: 'win32-serialport' | 'win32-potsmodem'): Observation | undefined {
  const path = normalizePortPath(source === 'win32-potsmodem' ? raw.AttachedTo : raw.DeviceID, 'win32')
  if (!path) return undefined
  const friendlyName = text(raw.Name)
  // Never expose the instance suffix (which can contain a persistent device serial number).
  const pnp = typeof raw.PNPDeviceID === 'string' ? raw.PNPDeviceID : ''
  const usb = /^USB\\/i.test(pnp)
  const vendorId = usb ? /(?:\\|&)VID_([\da-f]{4})(?=&|\\|$)/i.exec(pnp)?.[1].toUpperCase() : undefined
  const productId = usb ? /(?:\\|&)PID_([\da-f]{4})(?=&|\\|$)/i.exec(pnp)?.[1].toUpperCase() : undefined
  return { source, port: { path, friendlyName, manufacturer: text(raw.Manufacturer), vendorId, productId, status: text(raw.Status), category: source === 'win32-potsmodem' ? (usb ? 'usb-modem' : 'unknown') : category(friendlyName), transport: usb ? 'usb' : 'serial' } }
}

export function mergeDiscovery(observations: readonly Observation[], platform: string): DiscoveredPort[] {
  const groups = new Map<string, Observation[]>()
  for (const observation of observations) {
    const key = normalizePortPath(observation.port.path, platform)
    if (key) groups.set(key, [...(groups.get(key) ?? []), observation])
  }
  return [...groups].map(([path, entries]) => {
    const result: DiscoveredPort = { path, category: 'unknown', transport: 'unknown', sources: [...new Set(entries.map(entry => entry.source))] }
    const conflicts: NonNullable<PortInfo['conflicts']> = []
    for (const field of fields) {
      const values = entries.flatMap(entry => {
        const value = entry.port[field]
        return value ? [{ source: entry.source, value }] : []
      }).sort((a, b) => priority[b.source] - priority[a.source])
      if (!values.length) continue
      // More specific CIM modem evidence wins, followed by CIM serial and SerialPort.
      const refined = field === 'category' ? values.find(v => !['serial', 'unknown'].includes(v.value))
        : field === 'transport' ? values.find(v => !['serial', 'unknown'].includes(v.value)) : undefined
      Object.assign(result, { [field]: (refined ?? values[0]).value })
      // A generic classification is a refinement, not contradictory hardware data.
      const concrete = field === 'category' ? values.filter(v => !['serial', 'unknown'].includes(v.value))
        : field === 'transport' ? values.filter(v => v.value !== 'serial' && v.value !== 'unknown') : values
      if (new Set(concrete.map(v => v.value)).size > 1) conflicts.push({ field, values })
    }
    if (conflicts.length) result.conflicts = conflicts
    return result
  }).sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }))
}

interface DiscoveryOptions {
  platform?: NodeJS.Platform
  serialList?: () => Promise<PortInfo[]>
  cimList?: (signal?: AbortSignal) => Promise<WindowsCimResult>
  timeoutMs?: number
  now?: () => Date
}
class DiscoveryTimeout extends Error { readonly code = 'timeout' }

/** One current snapshot, independent providers, no cached devices or physical handles. */
export function createDeviceDiscovery(options: DiscoveryOptions = {}) {
  const platform = options.platform ?? process.platform
  const nativeEvidence = new WeakMap<PortInfo[], Map<string, DeviceIdentity>>()
  const snapshotEvidence = new WeakMap<DiscoveryResult, ReadonlyMap<string, DeviceIdentity>>()
  const serialList = options.serialList ?? createDiscovery(undefined, (raw, normalized) => {
    const identities = new Map<string, DeviceIdentity>()
    const conflicts = new Set<string>()
    for (const row of raw) {
      const path = normalizePortPath(row?.path, platform), identity = row ? nativeIdentity(row) : undefined
      if (path && identity) collectNativeIdentity(identities, conflicts, path, identity)
    }
    nativeEvidence.set(normalized, identities)
  })
  const cimList = options.cimList ?? createWindowsCimProvider({ platform })
  const timeoutMs = options.timeoutMs ?? CIM_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw Error('Invalid discovery timeout')
  let pending: Promise<DiscoveryResult> | undefined
  let nativePending: Promise<PortInfo[]> | undefined
  let disposed = false
  let controller: AbortController | undefined

  function bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      const cancel = () => { cleanup(); reject(Error('Discovery cancelled')) }
      const timer = setTimeout(() => { cleanup(); reject(new DiscoveryTimeout('Discovery timed out')) }, timeoutMs)
      function cleanup() { clearTimeout(timer); signal.removeEventListener('abort', cancel) }
      signal.addEventListener('abort', cancel, { once: true })
      operation.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
      if (signal.aborted) { cleanup(); cancel() }
    })
  }

  function failure(source: DiscoverySource, error: unknown): DiscoveryProviderStatus {
    const timeout = error instanceof DiscoveryTimeout || (typeof error === 'object' && error !== null && 'code' in error && error.code === 'timeout')
    return { source, status: timeout ? 'timeout' : 'error', message: timeout ? 'Discovery timed out. Refresh to retry.' : 'Provider unavailable. Refresh to retry.' }
  }

  function discover(): Promise<DiscoveryResult> {
    if (disposed) return Promise.reject(Error('Discovery service disposed'))
    if (pending) return pending
    const current = new AbortController()
    const identityCandidates = new Map<string, DeviceIdentity[]>()
    const collectIdentity = (path: string | undefined, identity: DeviceIdentity | undefined) => {
      if (path && identity) identityCandidates.set(path, [...(identityCandidates.get(path) ?? []), identity])
    }
    controller = current
    // A timed-out native call cannot be cancelled by serialport. Keep its own
    // single-flight guard until it settles; subsequent scans never overlap it.
    // If a previous scan expired, its eventual result belongs only to that scan.
    // Report this provider as incomplete until it settles; do not reuse old data.
    const nativeOperation = nativePending ? Promise.reject(new DiscoveryTimeout('Previous native discovery is still finishing'))
      : (nativePending = Promise.resolve().then(serialList).finally(() => { nativePending = undefined }))
    const serial = bounded(nativeOperation, current.signal).then(ports => {
      if (!Array.isArray(ports)) throw Error('Invalid port list')
      for (const [path, identity] of nativeEvidence.get(ports) ?? []) collectIdentity(path, identity)
      return ports.flatMap(port => { const row = serialObservation(port, platform); return row ? [row] : [] })
    })
    const cim = platform === 'win32' ? bounded(Promise.resolve().then(() => cimList(current.signal)), current.signal) : undefined
    pending = Promise.allSettled(cim ? [serial, cim] as const : [serial] as const).then(results => {
      if (disposed || current.signal.aborted) throw Error('Discovery cancelled')
      const observations: Observation[] = [], providers: DiscoveryProviderStatus[] = []
      const nativeResult = results[0]
      if (nativeResult.status === 'fulfilled') {
        observations.push(...nativeResult.value as Observation[])
        providers.push({ source: 'serialport', status: 'ok' })
      } else providers.push(failure('serialport', nativeResult.reason))
      const cimResult = results[1]
      if (cimResult) {
        if (cimResult.status === 'fulfilled') {
          const result = cimResult.value as WindowsCimResult
          for (const [key, source] of [['serialPorts', 'win32-serialport'], ['modems', 'win32-potsmodem']] as const) {
            const outcome = result[key]
            if (outcome.ok) {
              providers.push({ source, status: 'ok' })
              for (const row of outcome.devices) {
                const observation = cimObservation(row, source)
                if (observation) {
                  observations.push(observation)
                  collectIdentity(observation.port.path, cimIdentity(row))
                }
              }
            } else providers.push(failure(source, outcome.error))
          }
        } else {
          providers.push(failure('win32-serialport', cimResult.reason), failure('win32-potsmodem', cimResult.reason))
        }
      }
      if (providers.every(provider => provider.status !== 'ok')) throw Error('Serial discovery failed. All discovery providers are unavailable; refresh to retry.')
      const result = { ports: mergeDiscovery(observations, platform), providers, partial: providers.some(provider => provider.status !== 'ok'), completedAt: (options.now?.() ?? new Date()).toISOString() }
      const identities = new Map<string, DeviceIdentity>()
      for (const [path, candidates] of identityCandidates) {
        // CIM devnode identity is preferred for continuity on Windows. A separate
        // reliable key may come from an explicit native serial number.
        const instances = candidates.filter(candidate => candidate.origin === 'cim')
        const selected = instances.length ? instances : candidates
        if (new Set(selected.map(candidate => candidate.instanceId)).size !== 1) continue
        const reliable = [...new Set(selected.flatMap(candidate => candidate.reliableId ? [candidate.reliableId] : []))]
        if (!reliable.length) reliable.push(...new Set(candidates.flatMap(candidate => candidate.reliableId ? [candidate.reliableId] : [])))
        identities.set(path, { instanceId: selected[0].instanceId, origin: selected[0].origin,
          ...(reliable.length === 1 ? { reliableId: reliable[0], reliableOrigin: candidates.find(candidate => candidate.reliableId === reliable[0])?.reliableOrigin } : {}) })
      }
      snapshotEvidence.set(result, identities)
      return result
    }).finally(() => { current.abort(); if (controller === current) controller = undefined; pending = undefined })
    return pending
  }

  return { discover, identitiesFor(result: DiscoveryResult) { return snapshotEvidence.get(result) ?? new Map<string, DeviceIdentity>() }, dispose() { disposed = true; controller?.abort() } }
}
