import type { DeviceSnapshot, DiscoveredPort, DiscoveryResult, DiscoverySource, HardwareEvent, MonitoredPort } from '../../shared/contracts'
import { normalizePortPath } from './device-discovery'
import type { DeviceIdentity } from './device-identity'
import type { UsbDevice, UsbDeviceInfo, UsbDriverInfo, UsbInterfaceInfo, UsbSnapshot } from '../../shared/contracts/usb'
import type { UsbDiscoveryOutcome } from './usb-types'

interface DiscoveryBackend {
  discover(): Promise<DiscoveryResult>
  /** Identity evidence stays in main; it is never copied into a public snapshot. */
  identitiesFor?(result: DiscoveryResult): ReadonlyMap<string, DeviceIdentity>
  usbFor?(result: DiscoveryResult): UsbDiscoveryOutcome
  dispose(): void
}
interface MonitorOptions {
  subscribeChanges?: (listener: () => void) => (() => void) | undefined
  platform?: NodeJS.Platform
  debounceMs?: number
  pollMs?: number
  settleMs?: number
  now?: () => Date
}
interface RetiredDevice { port: MonitoredPort; identity: DeviceIdentity; removedAt: number }
const HISTORY_LIMIT = 100
const TOMBSTONE_LIMIT = 128
const TOMBSTONE_TTL = 10 * 60 * 1000

function publicPort(port: DiscoveredPort, path: string): DiscoveredPort {
  // An explicit allowlist prevents private provider evidence entering IPC even
  // if a future backend accidentally attaches additional properties.
  return {
    path, category: port.category, transport: port.transport,
    sources: [...new Set(port.sources)].sort(),
    ...(port.friendlyName ? { friendlyName: port.friendlyName } : {}),
    ...(port.manufacturer ? { manufacturer: port.manufacturer } : {}),
    ...(port.vendorId ? { vendorId: port.vendorId } : {}),
    ...(port.productId ? { productId: port.productId } : {}),
    ...(port.status ? { status: port.status } : {}),
    ...(port.conflicts?.length ? { conflicts: port.conflicts.map(conflict => ({ field: conflict.field,
      values: conflict.values.map(value => ({ source: value.source, value: value.value })).sort((a, b) => a.source.localeCompare(b.source) || a.value.localeCompare(b.value)),
    })).sort((a, b) => a.field.localeCompare(b.field)) } : {}),
  }
}

function metadata(port: DiscoveredPort): string { return JSON.stringify(publicPort(port, port.path)) }
function replaced(previous?: DeviceIdentity, current?: DeviceIdentity): boolean {
  // CIM instance paths and a native serial identifier are different identity
  // namespaces. A provider outage must not look like replacement hardware.
  return !!previous && !!current && previous.origin === current.origin && (previous.instanceId !== current.instanceId ||
    (!!previous.reliableId && !!current.reliableId && previous.reliableOrigin === current.reliableOrigin && previous.reliableId !== current.reliableId))
}
function reliableKey(identity?: DeviceIdentity): string | undefined {
  return identity?.reliableId ? JSON.stringify([identity.reliableOrigin ?? '', identity.reliableId]) : undefined
}

function publicDriver(driver?: UsbDriverInfo): UsbDriverInfo | undefined {
  if (!driver) return undefined
  const result: UsbDriverInfo = {}
  for (const field of ['name', 'provider', 'version', 'inf'] as const) {
    const value = driver[field]?.trim()
    if (value) result[field] = value
  }
  return Object.keys(result).length ? result : undefined
}

/** Keep the greatest observed multiplicity without conflating distinct OS
 * functions that happen to expose identical (or absent) public descriptors. */
function mergeUsbInterfaces(previous: UsbInterfaceInfo[], current: UsbInterfaceInfo[]): UsbInterfaceInfo[] {
  const counts = (interfaces: UsbInterfaceInfo[]) => {
    const result = new Map<string, { info: UsbInterfaceInfo; count: number }>()
    for (const info of interfaces) {
      const key = JSON.stringify(info), entry = result.get(key)
      result.set(key, { info, count: (entry?.count ?? 0) + 1 })
    }
    return result
  }
  const merged = counts(previous)
  for (const [key, entry] of counts(current)) {
    if (entry.count > (merged.get(key)?.count ?? 0)) merged.set(key, entry)
  }
  return [...merged.values()].flatMap(({ info, count }) => Array.from({ length: count }, () => info))
}

function publicUsb(device: UsbDeviceInfo, platform: NodeJS.Platform): UsbDeviceInfo {
  const paths = (values: string[]) => [...new Set(values.flatMap(value => { const path = normalizePortPath(value, platform); return path ? [path] : [] }))].sort()
  const result: UsbDeviceInfo = { classification: device.classification, source: device.source, interfaces: [], serialPorts: paths(device.serialPorts) }
  for (const field of ['name', 'manufacturer'] as const) {
    const value = device[field]?.trim()
    if (value) result[field] = value
  }
  for (const field of ['vendorId', 'productId', 'revision'] as const) {
    const value = device[field]?.trim().toUpperCase()
    if (value) result[field] = value
  }
  for (const field of ['deviceClass', 'deviceSubclass', 'deviceProtocol', 'busNumber', 'deviceAddress'] as const) if (device[field] !== undefined) result[field] = device[field]
  const driver = publicDriver(device.driver)
  if (driver) result.driver = driver
  const interfaces = device.interfaces.map(info => {
    const current: UsbInterfaceInfo = { kind: info.kind, serialPorts: paths(info.serialPorts) }
    for (const field of ['interfaceNumber', 'alternateSetting', 'interfaceClass', 'interfaceSubclass', 'interfaceProtocol'] as const) if (info[field] !== undefined) current[field] = info[field]
    for (const field of ['name', 'osClass'] as const) {
      const value = info[field]?.trim()
      if (value) current[field] = value
    }
    const interfaceDriver = publicDriver(info.driver)
    if (interfaceDriver) current.driver = interfaceDriver
    return current
  })
  // Physical-node normalization already deduplicates exact OS identities. Two
  // distinct functions may legitimately have identical public descriptors.
  result.interfaces = interfaces.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return result
}

/** Missing optional properties are unknown, not confirmed metadata deletions.
 * Retain evidence only for the same continuously observed OS node. Complete
 * scans remain authoritative for topology and serial-port associations. */
function retainUsbMetadata(previous: UsbDeviceInfo, current: UsbDeviceInfo, incomplete: boolean, platform: NodeJS.Platform): UsbDeviceInfo {
  return publicUsb({ ...previous, ...current,
    classification: current.classification === 'device' && current.deviceClass === undefined ? previous.classification : current.classification,
    driver: { ...previous.driver, ...current.driver },
    serialPorts: incomplete ? [...previous.serialPorts, ...current.serialPorts] : current.serialPorts,
    interfaces: incomplete ? mergeUsbInterfaces(previous.interfaces, current.interfaces) : current.interfaces,
  }, platform)
}

function retainInterfaceMetadata(previous: UsbInterfaceInfo, current: UsbInterfaceInfo, incomplete: boolean): UsbInterfaceInfo {
  return { ...previous, ...current, driver: { ...previous.driver, ...current.driver },
    serialPorts: incomplete ? [...previous.serialPorts, ...current.serialPorts] : current.serialPorts,
  }
}

interface ObservedUsb { device: UsbDeviceInfo; interfaces?: Map<string, UsbInterfaceInfo> }

function usbLabel(device: UsbDeviceInfo): string {
  return device.name || (device.vendorId && device.productId ? `${device.vendorId}:${device.productId}` : 'USB device')
}

interface UsbChanges { snapshot?: UsbSnapshot; events: HardwareEvent[]; detectedPorts: Set<string>; removedPorts: Set<string> }

/** Read-only hardware monitoring. Owns scheduling, not native device handles. */
export class DeviceMonitor {
  private readonly platform: NodeJS.Platform
  private readonly debounceMs: number
  private readonly settleMs: number
  private readonly listeners = new Set<(snapshot: DeviceSnapshot) => void>()
  private readonly identities = new Map<string, DeviceIdentity>()
  private readonly retired = new Map<string, RetiredDevice>()
  private readonly usbInstances = new Map<string, UsbDevice>()
  private readonly usbInterfaces = new Map<string, Map<string, UsbInterfaceInfo>>()
  private value: DeviceSnapshot = { ports: [], providers: [], partial: false, completedAt: '', revision: 0, monitoring: 'polling', stalePaths: [], events: [] }
  private unsubscribe?: () => void
  private pollTimer?: ReturnType<typeof setTimeout>
  private changeTimer?: ReturnType<typeof setTimeout>
  private settleTimer?: ReturnType<typeof setTimeout>
  private pauseTimer?: ReturnType<typeof setTimeout>
  private finishPause?: () => void
  private pending?: Promise<DeviceSnapshot>
  private started = false
  private disposed = false
  private generation = 0
  private eventAt = -Infinity
  private settleNeeded = false
  private nextKey = 0
  private nextEvent = 0
  private failure = ''
  private usbFailure = ''
  private nextUsbKey = 0

  constructor(private readonly backend: DiscoveryBackend, private readonly options: MonitorOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.debounceMs = options.debounceMs ?? 500
    this.settleMs = options.settleMs ?? 1500
    for (const duration of [this.debounceMs, this.settleMs, options.pollMs ?? 5000]) {
      if (!Number.isFinite(duration) || duration < 1) throw Error('Invalid monitoring interval')
    }
  }

  start(): void {
    if (this.started || this.disposed) return
    this.started = true
    try { this.unsubscribe = this.options.subscribeChanges?.(() => this.hardwareChanged()) } catch { /* Periodic discovery remains available. */ }
    this.value.monitoring = this.unsubscribe ? 'native' : 'polling'
    void this.refresh()
  }

  snapshot(): DeviceSnapshot { return structuredClone(this.value) }

  subscribe(listener: (snapshot: DeviceSnapshot) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  refresh(): Promise<DeviceSnapshot> {
    if (this.disposed) return Promise.reject(Error('Device monitor disposed'))
    if (this.pending) return this.pending
    clearTimeout(this.pollTimer)
    clearTimeout(this.changeTimer)
    this.pollTimer = this.changeTimer = undefined
    this.pending = Promise.resolve().then(() => this.scan()).finally(() => {
      this.pending = undefined
      if (!this.disposed && this.started) {
        const interval = this.options.pollMs ?? (this.value.monitoring === 'native' ? 30000 : this.platform === 'win32' ? 10000 : 5000)
        this.pollTimer = setTimeout(() => { this.pollTimer = undefined; void this.refresh() }, interval)
        if (this.settleNeeded) {
          this.settleNeeded = false
          clearTimeout(this.settleTimer)
          this.settleTimer = setTimeout(() => { this.settleTimer = undefined; void this.refresh() }, this.settleMs)
        }
      }
    })
    return this.pending
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    clearTimeout(this.pollTimer); clearTimeout(this.changeTimer); clearTimeout(this.settleTimer); clearTimeout(this.pauseTimer)
    this.pollTimer = this.changeTimer = this.settleTimer = this.pauseTimer = undefined
    this.finishPause?.()
    this.finishPause = undefined
    try { this.unsubscribe?.() } finally {
      this.unsubscribe = undefined
      this.listeners.clear()
      this.identities.clear()
      this.retired.clear()
      this.usbInstances.clear()
      this.usbInterfaces.clear()
      this.backend.dispose()
    }
  }

  private hardwareChanged(): void {
    if (this.disposed) return
    ++this.generation
    this.eventAt = Date.now()
    this.settleNeeded = true
    clearTimeout(this.pollTimer); clearTimeout(this.changeTimer); clearTimeout(this.settleTimer)
    this.pollTimer = this.changeTimer = this.settleTimer = undefined
    // An in-flight scan owns the one follow-up. Its result is invalidated even
    // if the OS query started before the event and completes afterwards.
    if (!this.pending) this.changeTimer = setTimeout(() => { this.changeTimer = undefined; void this.refresh() }, this.debounceMs)
  }

  private async scan(): Promise<DeviceSnapshot> {
    while (!this.disposed) {
      const remaining = this.eventAt + this.debounceMs - Date.now()
      if (remaining > 0) {
        await new Promise<void>(resolve => { this.finishPause = resolve; this.pauseTimer = setTimeout(resolve, remaining) })
        this.pauseTimer = undefined; this.finishPause = undefined
        if (this.disposed) break
        // Further native changes may have extended the debounce period.
        if (this.eventAt + this.debounceMs > Date.now()) continue
      }
      const generation = this.generation
      let result: DiscoveryResult
      try { result = await this.backend.discover() } catch {
        if (this.disposed) break
        if (generation !== this.generation) continue
        this.failed()
        break
      }
      if (this.disposed) break
      if (generation !== this.generation) continue
      this.accept(result)
      break
    }
    return this.snapshot()
  }

  private event(type: HardwareEvent['type'], path?: string, previousPath?: string, scope?: 'usb'): HardwareEvent {
    return { id: 0, type, time: (this.options.now?.() ?? new Date()).toISOString(), ...(path ? { path } : {}), ...(previousPath ? { previousPath } : {}), ...(scope ? { scope } : {}) }
  }

  private publish(next: DeviceSnapshot, events: HardwareEvent[]): void {
    const state = (snapshot: DeviceSnapshot) => JSON.stringify({ ports: snapshot.ports, providers: snapshot.providers, partial: snapshot.partial, monitoring: snapshot.monitoring, stalePaths: snapshot.stalePaths, error: snapshot.error,
      usb: snapshot.usb ? { devices: snapshot.usb.devices, status: snapshot.usb.status, stale: snapshot.usb.stale, message: snapshot.usb.message } : undefined })
    const changed = state(next) !== state(this.value) || events.length > 0
    next.events = [...this.value.events, ...events.map(event => ({ ...event, id: ++this.nextEvent }))].slice(-HISTORY_LIMIT)
    next.revision = this.value.revision + (changed ? 1 : 0)
    this.value = next
    if (changed) for (const listener of this.listeners) {
      try { listener(this.snapshot()) } catch { /* One observer cannot stop monitoring or another observer. */ }
    }
  }

  private failed(): void {
    const events = this.failure === 'all' ? [] : [this.event('discovery-failed')]
    this.failure = 'all'
    const usb = this.backend.usbFor ? this.acceptUsbOutcome({ observations: [], status: 'error', message: 'USB discovery failed. Refresh to retry.' }) : undefined
    this.publish({ ...this.value, partial: true, stalePaths: this.value.ports.map(port => port.path), error: 'Device discovery failed. Previously discovered devices are unverified; refresh to retry.', ...(usb?.snapshot ? { usb: usb.snapshot } : {}) }, [...events, ...(usb?.events ?? [])])
  }

  private acceptUsb(result: DiscoveryResult): UsbChanges {
    if (!this.backend.usbFor) return { events: [], detectedPorts: new Set(), removedPorts: new Set() }
    let outcome: UsbDiscoveryOutcome
    try { outcome = this.backend.usbFor(result) } catch { outcome = { observations: [], status: 'error', message: 'USB discovery failed. Refresh to retry.' } }
    return this.acceptUsbOutcome(outcome)
  }

  private acceptUsbOutcome(outcome: UsbDiscoveryOutcome): UsbChanges {
    const events: HardwareEvent[] = [], detectedPorts = new Set<string>(), removedPorts = new Set<string>()
    const incomplete = outcome.status !== 'ok'
    const incoming = new Map<string, ObservedUsb>()
    // Sort normalized observations first so provider row order and duplicate
    // physical nodes cannot generate spurious metadata updates.
    const observations = (outcome.status === 'ok' || outcome.status === 'partial' ? outcome.observations : [])
      .map(observation => {
        const normalizeIdentity = (value: string) => this.platform === 'win32' ? value.toUpperCase() : value
        const device = publicUsb(observation.device, this.platform)
        const interfaces = observation.interfaceInstances ? new Map(observation.interfaceInstances.map(row => [normalizeIdentity(row.instanceId),
          publicUsb({ ...device, interfaces: [row.info] }, this.platform).interfaces[0],
        ])) : undefined
        return { instanceId: normalizeIdentity(observation.instanceId), device, interfaces }
      })
      .sort((a, b) => JSON.stringify(a.device).localeCompare(JSON.stringify(b.device)))
    for (const { instanceId, device, interfaces } of observations) {
      if (!instanceId) continue
      const previous = incoming.get(instanceId)
      if (!previous) { incoming.set(instanceId, { device, interfaces }); continue }
      const combined = retainUsbMetadata(previous.device, device, true, this.platform)
      const combinedInterfaces = interfaces && previous.interfaces ? new Map(previous.interfaces) : undefined
      if (combinedInterfaces && interfaces) for (const [id, info] of interfaces) {
        const old = combinedInterfaces.get(id)
        combinedInterfaces.set(id, old ? retainInterfaceMetadata(old, info, true) : info)
      }
      if (combinedInterfaces) combined.interfaces = [...combinedInterfaces.values()]
      incoming.set(instanceId, { device: publicUsb(combined, this.platform), interfaces: combinedInterfaces })
    }
    const next = new Map<string, UsbDevice>()
    const nextInterfaces = new Map<string, Map<string, UsbInterfaceInfo>>()
    for (const [instanceId, observed] of incoming) {
      const previous = this.usbInstances.get(instanceId)
      let device = previous ? retainUsbMetadata(previous, observed.device, incomplete, this.platform) : observed.device
      if (observed.interfaces) {
        const oldInterfaces = this.usbInterfaces.get(instanceId)
        const interfaces = incomplete ? new Map(oldInterfaces) : new Map<string, UsbInterfaceInfo>()
        for (const [id, info] of observed.interfaces) {
          const old = oldInterfaces?.get(id)
          interfaces.set(id, old ? retainInterfaceMetadata(old, info, incomplete) : info)
        }
        // Private OS identity, not descriptors or interface numbers, establishes
        // whether optional metadata belongs to the same function across scans.
        device = publicUsb({ ...device, interfaces: [...interfaces.values()] }, this.platform)
        nextInterfaces.set(instanceId, interfaces)
      }
      const current: UsbDevice = { ...device, deviceKey: previous?.deviceKey ?? `usb-${++this.nextUsbKey}` }
      next.set(instanceId, current)
      if (!previous) {
        events.push(this.event('detected', usbLabel(current), undefined, 'usb'))
        for (const path of current.serialPorts) detectedPorts.add(path)
      } else if (JSON.stringify(publicUsb(previous, this.platform)) !== JSON.stringify(device)) events.push(this.event('updated', usbLabel(current), undefined, 'usb'))
    }
    for (const [instanceId, previous] of this.usbInstances) {
      if (next.has(instanceId)) continue
      if (incomplete) {
        next.set(instanceId, previous)
        const interfaces = this.usbInterfaces.get(instanceId)
        if (interfaces) nextInterfaces.set(instanceId, interfaces)
      }
      else {
        events.push(this.event('removed', usbLabel(previous), undefined, 'usb'))
        for (const path of previous.serialPorts) removedPorts.add(path)
      }
    }
    this.usbInstances.clear()
    for (const [instanceId, device] of next) this.usbInstances.set(instanceId, device)
    this.usbInterfaces.clear()
    for (const [instanceId, interfaces] of nextInterfaces) this.usbInterfaces.set(instanceId, interfaces)
    const failure = ['partial', 'error'].includes(outcome.status) ? outcome.status : ''
    if (failure && failure !== this.usbFailure) events.push(this.event('discovery-failed', undefined, undefined, 'usb'))
    this.usbFailure = failure
    const completedAt = outcome.status === 'ok' || outcome.status === 'partial' ? outcome.completedAt ?? this.value.usb?.completedAt : this.value.usb?.completedAt
    return { snapshot: { devices: [...next.values()].sort((a, b) => a.deviceKey.localeCompare(b.deviceKey, undefined, { numeric: true })),
      status: outcome.status, stale: incomplete && (outcome.status !== 'unsupported' || next.size > 0),
      ...(outcome.message ? { message: outcome.message } : {}), ...(completedAt ? { completedAt } : {}),
    }, events, detectedPorts, removedPorts }
  }

  private accept(result: DiscoveryResult): void {
    const usb = this.acceptUsb(result)
    if (result.providers.length > 0 && result.providers.every(provider => provider.status !== 'ok')) {
      const events = this.failure === 'all' ? [] : [this.event('discovery-failed')]
      this.failure = 'all'
      this.publish({ ...this.value, providers: result.providers.map(provider => ({ ...provider })).sort((a, b) => a.source.localeCompare(b.source)), partial: true,
        stalePaths: this.value.ports.map(port => port.path), error: 'Device discovery failed. Previously discovered devices are unverified; refresh to retry.',
        ...(usb.snapshot ? { usb: usb.snapshot } : {}),
      }, [...events, ...usb.events])
      return
    }
    const time = Date.now()
    for (const [key, entry] of this.retired) if (time - entry.removedAt > TOMBSTONE_TTL) this.retired.delete(key)
    const providerState = new Map(result.providers.map(provider => [provider.source, provider.status]))
    const incomplete = (sources: DiscoverySource[]) => sources.some(source => providerState.get(source) !== 'ok')
    const incoming = new Map<string, DiscoveredPort>()
    for (const port of result.ports) {
      const path = normalizePortPath(port.path, this.platform)
      if (!path) continue
      const previous = incoming.get(path)
      incoming.set(path, publicPort(previous ? { ...previous, ...port, sources: [...previous.sources, ...port.sources] } : port, path))
    }
    const evidence = new Map<string, DeviceIdentity>()
    for (const [path, identity] of this.backend.identitiesFor?.(result) ?? []) {
      const normalized = normalizePortPath(path, this.platform)
      if (normalized) evidence.set(normalized, identity)
    }
    const previousByPath = new Map(this.value.ports.map(port => [port.path, port]))
    const next: MonitoredPort[] = [], stalePaths: string[] = [], changes: HardwareEvent[] = [], removals: HardwareEvent[] = []
    const used = new Set<string>(), nextIdentities = new Map<string, DeviceIdentity>()
    const reliableCounts = new Map<string, number>()
    for (const path of incoming.keys()) {
      const reliable = reliableKey(evidence.get(path))
      if (reliable) reliableCounts.set(reliable, (reliableCounts.get(reliable) ?? 0) + 1)
    }
    for (let [path, port] of incoming) {
      const previous = previousByPath.get(path), identity = evidence.get(path)
      const previousIdentity = previous ? this.identities.get(previous.deviceKey) : undefined
      const replacement = replaced(previousIdentity, identity)
      let match = !replacement ? previous : undefined
      let moved = false
      const reliable = reliableKey(identity)
      if (!previous && reliable && reliableCounts.get(reliable) === 1) {
        const candidates = new Map<string, MonitoredPort>()
        for (const old of this.value.ports) if (!incoming.has(old.path) && reliableKey(this.identities.get(old.deviceKey)) === reliable) candidates.set(old.deviceKey, old)
        for (const [key, old] of this.retired) if (reliableKey(old.identity) === reliable) candidates.set(key, old.port)
        if (candidates.size === 1) {
          const candidate = [...candidates.values()][0]
          if (!used.has(candidate.deviceKey)) { match = candidate; moved = true }
        }
      }
      if (previous && !replacement && incomplete(previous.sources)) {
        stalePaths.push(path)
        // Preserve evidence from unavailable sources and mark it unverified.
        // A missing provider must not manufacture metadata/source churn.
        port = publicPort({ ...previous, ...port,
          friendlyName: port.friendlyName ?? previous.friendlyName,
          manufacturer: port.manufacturer ?? previous.manufacturer,
          vendorId: port.vendorId ?? previous.vendorId, productId: port.productId ?? previous.productId,
          status: port.status ?? previous.status,
          category: ['serial', 'unknown'].includes(port.category) ? previous.category : port.category,
          transport: ['serial', 'unknown'].includes(port.transport) ? previous.transport : port.transport,
          sources: [...port.sources, ...previous.sources.filter(source => providerState.get(source) !== 'ok')],
          conflicts: port.conflicts ?? previous.conflicts,
        }, path)
      }
      const deviceKey = match?.deviceKey ?? `physical-${++this.nextKey}`
      const current = { ...port, deviceKey }
      next.push(current); used.add(deviceKey); this.retired.delete(deviceKey)
      const retainedIdentity = previousIdentity?.origin === 'cim' && identity?.origin === 'native' && previous && incomplete(previous.sources)
        ? previousIdentity : identity ?? (match ? this.identities.get(match.deviceKey) : undefined)
      if (retainedIdentity) nextIdentities.set(deviceKey, retainedIdentity)
      if (!match) changes.push(this.event('detected', path))
      else if (moved) changes.push(this.event('reconnected', path, match.path))
      else if (metadata(match) !== metadata(current)) changes.push(this.event('updated', path))
    }
    for (const previous of this.value.ports) {
      if (used.has(previous.deviceKey)) continue
      if (!incoming.has(previous.path) && incomplete(previous.sources)) {
        next.push(previous); stalePaths.push(previous.path)
        const identity = this.identities.get(previous.deviceKey)
        if (identity) nextIdentities.set(previous.deviceKey, identity)
        continue
      }
      removals.push(this.event('removed', previous.path))
      const identity = this.identities.get(previous.deviceKey)
      if (identity?.reliableId) this.retired.set(previous.deviceKey, { port: previous, identity, removedAt: time })
    }
    while (this.retired.size > TOMBSTONE_LIMIT) this.retired.delete(this.retired.keys().next().value!)
    this.identities.clear()
    for (const [key, identity] of nextIdentities) this.identities.set(key, identity)
    const providers = result.providers.map(provider => ({ ...provider })).sort((a, b) => a.source.localeCompare(b.source))
    const failure = providers.filter(provider => provider.status !== 'ok').map(provider => `${provider.source}:${provider.status}`).join('|')
    if (failure && failure !== this.failure) changes.push(this.event('discovery-failed'))
    this.failure = failure
    this.publish({ ports: next.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true })), providers,
      partial: result.partial, completedAt: result.completedAt, revision: this.value.revision, monitoring: this.value.monitoring,
      stalePaths: [...new Set(stalePaths)].sort(), events: [], ...(usb.snapshot ? { usb: usb.snapshot } : {}),
    }, [...removals, ...changes].filter(event => {
      if (!event.path) return true
      if (event.type === 'detected' || event.type === 'reconnected') return !usb.detectedPorts.has(event.path)
      return event.type !== 'removed' || !usb.removedPorts.has(event.path)
    }).concat(usb.events))
  }
}
