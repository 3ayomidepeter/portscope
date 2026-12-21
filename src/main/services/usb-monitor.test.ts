import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DiscoveredPort, DiscoveryResult } from '../../shared/contracts'
import type { UsbDeviceInfo } from '../../shared/contracts/usb'
import type { UsbDiscoveryOutcome, UsbObservation } from './usb-types'
import { DeviceMonitor } from './device-monitor'
import { normalizeUsbInventory } from './usb-discovery'
import type { UsbInventoryNode } from './usb-types'

const serialPort = (path: string): DiscoveredPort => ({ path, category: 'serial', transport: 'serial', sources: ['serialport'] })
const serialResult = (paths: string[] = []): DiscoveryResult => ({ ports: paths.map(serialPort), providers: [{ source: 'serialport', status: 'ok' }], partial: false, completedAt: '2026-04-01T00:00:00.000Z' })
const device = (extra: Partial<UsbDeviceInfo> = {}): UsbDeviceInfo => ({ name: 'USB phone', vendorId: '04E8', productId: '6860', classification: 'composite', source: 'windows-pnp', interfaces: [], serialPorts: [], ...extra })
const observation = (instanceId = 'private-device-one', extra: Partial<UsbDeviceInfo> = {}): UsbObservation => ({ instanceId, device: device(extra) })
const outcome = (observations: UsbObservation[], status: UsbDiscoveryOutcome['status'] = 'ok'): UsbDiscoveryOutcome => ({ observations, status, completedAt: '2026-04-01T00:00:00.000Z' })
const inventoryOutcome = (nodes: UsbInventoryNode[], status: UsbDiscoveryOutcome['status'] = 'ok') => normalizeUsbInventory({ nodes, source: 'windows-pnp', status })
const monitors: DeviceMonitor[] = []
const fixture = (options: ConstructorParameters<typeof DeviceMonitor>[1] = {}) => {
  let serial = serialResult(), usb = outcome([])
  const sidecars = new WeakMap<DiscoveryResult, UsbDiscoveryOutcome>()
  const backend = {
    discover: vi.fn(async () => { const result = structuredClone(serial); sidecars.set(result, structuredClone(usb)); return result }),
    usbFor: vi.fn((result: DiscoveryResult) => sidecars.get(result)!),
    dispose: vi.fn(),
  }
  const monitor = new DeviceMonitor(backend, { platform: 'win32', ...options }); monitors.push(monitor)
  return { backend, monitor, setSerial: (value: DiscoveryResult) => { serial = value }, setUsb: (value: UsbDiscoveryOutcome) => { usb = value }, bind: (result: DiscoveryResult, value: UsbDiscoveryOutcome) => { sidecars.set(result, value) } }
}
afterEach(() => { for (const monitor of monitors.splice(0)) monitor.dispose(); vi.useRealTimers() })

describe('USB inventory in the device monitor', () => {
  it('canonicalizes optional metadata, ordering and volatile fields before comparing snapshots', async () => {
    const f = fixture(), first = observation('private-one', { name: 'USB phone', vendorId: '04E8', revision: '041A', driver: { name: 'usbccgp', provider: 'Microsoft' },
      interfaces: [{ kind: 'function', interfaceNumber: 0, name: 'MTP', serialPorts: [] }, { kind: 'function', interfaceNumber: 3, driver: { name: 'modem', version: '1.0' }, serialPorts: ['COM13', 'COM14'] }], serialPorts: ['COM13', 'COM14'],
    })
    f.setUsb(outcome([first])); const initial = await f.monitor.refresh()
    const reordered = observation('PRIVATE-ONE', { ...first.device, name: ' USB phone ', vendorId: '04e8', revision: '041a', driver: { provider: ' Microsoft ', name: 'usbccgp ' },
      interfaces: [{ serialPorts: ['com14', 'COM13', 'com13'], driver: { version: '1.0', name: ' modem ' }, interfaceNumber: 3, kind: 'function' }, { name: ' MTP ', serialPorts: [], interfaceNumber: 0, kind: 'function' }], serialPorts: ['com14', 'COM13'],
    })
    Object.assign(reordered.device, { scannedAt: 'later', observedAt: 'later' })
    Object.assign(reordered.device.driver!, { scannedAt: 'later' })
    Object.assign(reordered.device.interfaces[0], { scannedAt: 'later' })
    f.setUsb({ ...outcome([reordered]), completedAt: '2026-04-01T01:00:00.000Z' })
    const unchanged = await f.monitor.refresh()
    expect(unchanged.revision).toBe(initial.revision)
    expect(unchanged.events).toEqual(initial.events)
    expect(unchanged.usb?.devices).toEqual(initial.usb?.devices)
    expect(JSON.stringify(unchanged)).not.toMatch(/scannedAt|observedAt/)
  })

  it('keeps previously observed optional values on successful scans and accepts actual new values', async () => {
    const f = fixture()
    f.setUsb(outcome([observation('private-one', { manufacturer: 'Maker', revision: '0100', deviceClass: 239, deviceSubclass: 2, deviceProtocol: 1, busNumber: 1, deviceAddress: 5,
      driver: { name: 'usbccgp', provider: 'Microsoft', version: '1.0', inf: 'usb.inf' },
    })]))
    const initial = await f.monitor.refresh()
    f.setUsb(outcome([observation('private-one', { classification: 'device' })]))
    const omitted = await f.monitor.refresh()
    expect(omitted.usb?.devices).toEqual(initial.usb?.devices)
    expect(omitted.revision).toBe(initial.revision)
    expect(omitted.events).toEqual(initial.events)
    f.setUsb(outcome([observation('private-one', { revision: '0200', deviceAddress: 6, driver: { version: '2.0' } })]))
    const changed = await f.monitor.refresh()
    expect(changed.usb?.devices[0]).toMatchObject({ manufacturer: 'Maker', revision: '0200', deviceAddress: 6, driver: { name: 'usbccgp', version: '2.0', provider: 'Microsoft', inf: 'usb.inf' } })
    expect(changed.events.map(event => event.type)).toEqual(['detected', 'updated'])
    expect((await f.monitor.refresh()).events).toEqual(changed.events)
    f.setUsb(outcome([observation('private-one', { classification: 'device', deviceClass: 0 })]))
    expect((await f.monitor.refresh()).usb?.devices[0]).toMatchObject({ classification: 'device', deviceClass: 0 })
  })

  it('uses private OS function identities to retain optional fields without duplicating partial interfaces', async () => {
    const f = fixture(), parent: UsbInventoryNode = { id: 'private-parent', kind: 'device', name: 'Phone', composite: true }
    const modem: UsbInventoryNode = { id: 'private-modem', parentId: parent.id, kind: 'function', interfaceNumber: 3, interfaceClass: 2, name: 'Modem', serialPorts: ['COM13'], driver: { name: 'modem', version: '1.0' } }
    const mtp: UsbInventoryNode = { id: 'private-mtp', parentId: parent.id, kind: 'function', interfaceNumber: 0, interfaceClass: 6, name: 'MTP' }
    f.setUsb(inventoryOutcome([parent, modem, mtp])); const initial = await f.monitor.refresh()
    f.setUsb(inventoryOutcome([{ ...parent, composite: undefined }, { id: mtp.id, parentId: parent.id, kind: 'function' }, { id: modem.id, parentId: parent.id, kind: 'function', serialPorts: ['com13'] }]))
    const missing = await f.monitor.refresh()
    expect(missing.usb?.devices).toEqual(initial.usb?.devices)
    expect(missing.revision).toBe(initial.revision)
    f.setUsb(inventoryOutcome([parent, { id: modem.id, parentId: parent.id, kind: 'function', driver: { version: '2.0' } }], 'partial'))
    const partial = await f.monitor.refresh()
    expect(partial.usb?.devices[0].interfaces).toHaveLength(2)
    expect(partial.usb?.devices[0].interfaces.find(info => info.interfaceNumber === 3)).toMatchObject({ name: 'Modem', interfaceClass: 2, serialPorts: ['COM13'], driver: { name: 'modem', version: '2.0' } })
    expect(partial.events.map(event => event.type)).toEqual(['detected', 'updated', 'discovery-failed'])
    expect((await f.monitor.refresh()).events).toEqual(partial.events)
    expect(JSON.stringify(partial)).not.toMatch(/private-|interfaceInstances|instanceId/)
  })

  it('keeps equal descriptor functions independent and never transfers metadata by interface number', async () => {
    const f = fixture(), parent: UsbInventoryNode = { id: 'parent', kind: 'device' }
    const first: UsbInventoryNode = { id: 'function-a', parentId: parent.id, kind: 'function', interfaceNumber: 3, driver: { name: 'driver-a' } }
    const second: UsbInventoryNode = { id: 'function-b', parentId: parent.id, kind: 'function', interfaceNumber: 3, driver: { name: 'driver-b' } }
    f.setUsb(inventoryOutcome([parent, first, second])); await f.monitor.refresh()
    f.setUsb(inventoryOutcome([parent, { ...first, driver: undefined }, { ...second, driver: undefined }]))
    const omitted = await f.monitor.refresh()
    expect(omitted.usb?.devices[0].interfaces.map(info => info.driver?.name).sort()).toEqual(['driver-a', 'driver-b'])
    expect(omitted.events.map(event => event.type)).toEqual(['detected'])
    f.setUsb(inventoryOutcome([parent, { ...first, id: 'replacement-function', driver: undefined }]))
    const replaced = await f.monitor.refresh()
    expect(replaced.usb?.devices[0].interfaces).toEqual([{ kind: 'function', interfaceNumber: 3, serialPorts: [] }])
    expect(replaced.events.at(-1)).toMatchObject({ type: 'updated', scope: 'usb' })
  })

  it('preserves complete topology removals and clears retained evidence after physical or interface removal', async () => {
    const f = fixture(), parent: UsbInventoryNode = { id: 'private-parent', kind: 'device', manufacturer: 'Old maker', revision: '0100' }
    const child: UsbInventoryNode = { id: 'private-child', parentId: parent.id, kind: 'function', name: 'Old function', serialPorts: ['COM13'], driver: { name: 'old-driver' } }
    f.setUsb(inventoryOutcome([parent, child])); const initial = await f.monitor.refresh()
    f.setUsb(inventoryOutcome([parent])); const removedInterface = await f.monitor.refresh()
    expect(removedInterface.usb?.devices[0]).toMatchObject({ interfaces: [], serialPorts: [] })
    expect(removedInterface.events.at(-1)).toMatchObject({ type: 'updated', scope: 'usb' })
    f.setUsb(inventoryOutcome([parent, { id: child.id, parentId: parent.id, kind: 'function' }]))
    expect((await f.monitor.refresh()).usb?.devices[0].interfaces).toEqual([{ kind: 'function', serialPorts: [] }])
    f.setUsb(inventoryOutcome([])); const removed = await f.monitor.refresh()
    expect(removed.usb?.devices).toEqual([])
    f.setUsb(inventoryOutcome([{ id: parent.id, kind: 'device' }])); const returned = await f.monitor.refresh()
    expect(returned.usb?.devices[0].deviceKey).not.toBe(initial.usb?.devices[0].deviceKey)
    expect(returned.usb?.devices[0].manufacturer).toBeUndefined()
    expect(returned.usb?.devices[0].revision).toBeUndefined()
    expect(returned.events.slice(-2).map(event => event.type)).toEqual(['removed', 'detected'])
  })

  it('assigns opaque keys, detects physical arrival/removal once, and clears private properties from snapshots', async () => {
    const f = fixture(), raw = observation()
    Object.assign(raw.device, { instanceId: 'private-leak', serialNumber: 'private-serial' })
    f.setUsb(outcome([raw])); const arrived = await f.monitor.refresh()
    expect(arrived.usb?.devices).toHaveLength(1)
    expect(arrived.usb?.devices[0].deviceKey).toMatch(/^usb-\d+$/)
    expect(arrived.events).toEqual([expect.objectContaining({ type: 'detected', scope: 'usb', path: 'USB phone' })])
    expect(JSON.stringify(arrived)).not.toMatch(/private-|instanceId|serialNumber/)
    const revision = arrived.revision
    f.setUsb({ ...outcome([raw]), completedAt: '2026-04-01T00:00:05.000Z' })
    expect((await f.monitor.refresh()).revision).toBe(revision)
    expect(f.monitor.snapshot().usb?.completedAt).toBe('2026-04-01T00:00:05.000Z')
    f.setUsb(outcome([])); const removed = await f.monitor.refresh()
    expect(removed.usb?.devices).toEqual([])
    expect(removed.events.at(-1)).toMatchObject({ type: 'removed', scope: 'usb', path: 'USB phone' })
  })

  it('deduplicates physical nodes and identical interfaces regardless of provider row ordering', async () => {
    const f = fixture(), modem = { kind: 'interface' as const, interfaceNumber: 3, interfaceClass: 2, serialPorts: ['com13'] }
    const mtp = { kind: 'interface' as const, interfaceNumber: 0, interfaceClass: 6, serialPorts: [] }
    f.setUsb(outcome([
      observation('private-one', { interfaces: [modem, mtp], serialPorts: ['COM13'] }),
      observation('PRIVATE-ONE', { interfaces: [modem], serialPorts: ['com13'], manufacturer: 'Manufacturer' }),
    ]))
    const first = await f.monitor.refresh()
    expect(first.usb?.devices).toHaveLength(1)
    expect(first.usb?.devices[0].interfaces).toHaveLength(2)
    expect(first.usb?.devices[0].serialPorts).toEqual(['COM13'])
    f.setUsb(outcome([
      observation('PRIVATE-ONE', { manufacturer: 'Manufacturer', interfaces: [modem], serialPorts: ['com13'] }),
      observation('private-one', { interfaces: [mtp, modem], serialPorts: ['COM13'] }),
    ]))
    const reordered = await f.monitor.refresh()
    expect(reordered.revision).toBe(first.revision)
    expect(reordered.events).toHaveLength(1)
    f.setUsb(outcome([observation('private-one', { manufacturer: 'Updated manufacturer', interfaces: [mtp, modem], serialPorts: ['COM13'] })]))
    expect((await f.monitor.refresh()).events.at(-1)).toMatchObject({ type: 'updated', scope: 'usb' })
  })

  it('keeps identical VID/PID devices separate and does not infer reconnection from descriptors', async () => {
    const f = fixture()
    f.setUsb(outcome([observation('private-one'), observation('private-two')]))
    const first = await f.monitor.refresh()
    expect(first.usb?.devices).toHaveLength(2)
    expect(new Set(first.usb?.devices.map(item => item.deviceKey)).size).toBe(2)
    f.setUsb(outcome([])); await f.monitor.refresh()
    f.setUsb(outcome([observation('private-one'), observation('private-three')]))
    const returned = await f.monitor.refresh()
    for (const current of returned.usb!.devices) expect(first.usb!.devices.map(item => item.deviceKey)).not.toContain(current.deviceKey)
    expect(returned.events.filter(event => event.type === 'reconnected')).toEqual([])
  })

  it('preserves distinct OS functions with identical public descriptors through unchanged and partial snapshots', async () => {
    const f = fixture(), anonymous = { kind: 'function' as const, serialPorts: [] }
    const physical = observation('private-one', { interfaces: [anonymous, { ...anonymous }] })
    f.setUsb(outcome([physical, physical]))
    const first = await f.monitor.refresh()
    expect(first.usb?.devices).toHaveLength(1)
    expect(first.usb?.devices[0].interfaces).toHaveLength(2)
    f.setUsb(outcome([observation('private-one', { interfaces: [{ ...anonymous }, anonymous] })]))
    expect((await f.monitor.refresh()).revision).toBe(first.revision)
    f.setUsb(outcome([observation('private-one', { interfaces: [anonymous] })], 'partial'))
    const partial = await f.monitor.refresh()
    expect(partial.usb?.devices[0].interfaces).toHaveLength(2)
    expect(partial.usb?.stale).toBe(true)
    expect(partial.events.map(event => event.type)).toEqual(['detected', 'discovery-failed'])
    expect((await f.monitor.refresh()).usb?.devices[0].interfaces).toHaveLength(2)
    f.setUsb(outcome([physical]))
    const recovered = await f.monitor.refresh()
    expect(recovered.usb?.devices[0].interfaces).toHaveLength(2)
    expect(recovered.events).toEqual(partial.events)
  })

  it('logs one physical USB arrival/removal instead of each associated serial interface', async () => {
    const f = fixture()
    f.setSerial(serialResult(['COM3', 'COM13', 'COM14']))
    f.setUsb(outcome([observation('private-phone', { serialPorts: ['COM13', 'COM14'], interfaces: [
      { kind: 'interface', interfaceNumber: 3, serialPorts: ['COM13'] }, { kind: 'interface', interfaceNumber: 4, serialPorts: ['COM14'] },
    ] })]))
    const first = await f.monitor.refresh()
    expect(first.ports).toHaveLength(3)
    expect(first.events.map(event => [event.scope, event.type, event.path])).toEqual([[undefined, 'detected', 'COM3'], ['usb', 'detected', 'USB phone']])
    f.setSerial(serialResult(['COM3'])); f.setUsb(outcome([]))
    const removed = await f.monitor.refresh()
    expect(removed.events.slice(first.events.length)).toEqual([expect.objectContaining({ type: 'removed', scope: 'usb' })])
  })

  it('retains serial-only arrival/removal when the same USB parent remains present', async () => {
    const f = fixture()
    f.setUsb(outcome([observation('private-phone', { serialPorts: ['COM13'] })]))
    await f.monitor.refresh()
    f.setSerial(serialResult(['COM13']))
    expect((await f.monitor.refresh()).events.at(-1)).toMatchObject({ type: 'detected', path: 'COM13' })
    f.setSerial(serialResult())
    const removed = await f.monitor.refresh()
    expect(removed.usb?.devices).toHaveLength(1)
    expect(removed.events.at(-1)).toMatchObject({ type: 'removed', path: 'COM13' })
    expect(removed.events.at(-1)?.scope).toBeUndefined()
  })

  it('preserves uncertain missing USB devices on partial/error results without false removal', async () => {
    const f = fixture()
    f.setUsb(outcome([observation('private-one'), observation('private-two', { name: 'USB keyboard' })]))
    const first = await f.monitor.refresh()
    f.setUsb(outcome([observation('private-one')], 'partial'))
    const partial = await f.monitor.refresh()
    expect(partial.usb).toMatchObject({ status: 'partial', stale: true })
    expect(partial.usb?.devices).toEqual(first.usb?.devices)
    expect(partial.events.at(-1)).toMatchObject({ type: 'discovery-failed', scope: 'usb' })
    expect((await f.monitor.refresh()).events).toEqual(partial.events)
    f.setUsb(outcome([], 'error'))
    const failure = await f.monitor.refresh()
    expect(failure.usb?.devices).toEqual(first.usb?.devices)
    expect(failure.events.filter(event => event.type === 'removed')).toEqual([])
    f.setUsb(outcome([observation('private-one')]))
    const recovered = await f.monitor.refresh()
    expect(recovered.usb).toMatchObject({ status: 'ok', stale: false })
    expect(recovered.usb?.devices).toHaveLength(1)
    expect(recovered.events.at(-1)).toMatchObject({ type: 'removed', scope: 'usb', path: 'USB keyboard' })
  })

  it('retains missing metadata and interfaces when a partial USB provider reports less evidence', async () => {
    const f = fixture()
    f.setUsb(outcome([observation('private-one', { manufacturer: 'Maker', revision: '0100', driver: { provider: 'Driver provider', version: '1.2' },
      interfaces: [{ kind: 'interface', interfaceNumber: 3, serialPorts: ['COM13'] }], serialPorts: ['COM13'],
    })]))
    const first = await f.monitor.refresh()
    f.setUsb(outcome([observation('private-one')], 'partial'))
    const partial = await f.monitor.refresh()
    expect(partial.usb?.devices).toEqual(first.usb?.devices)
    expect(partial.events.map(event => event.type)).toEqual(['detected', 'discovery-failed'])
  })

  it('continues USB discovery when every serial provider fails and keeps previous serial devices stale', async () => {
    const f = fixture(); f.setSerial(serialResult(['COM3'])); await f.monitor.refresh()
    f.setSerial({ ports: [], providers: [{ source: 'serialport', status: 'error' }], partial: true, completedAt: '' })
    f.setUsb(outcome([observation()]))
    const changed = await f.monitor.refresh()
    expect(changed.ports.map(port => port.path)).toEqual(['COM3'])
    expect(changed.stalePaths).toEqual(['COM3'])
    expect(changed.error).toContain('unverified')
    expect(changed.completedAt).toBe('2026-04-01T00:00:00.000Z')
    expect(changed.usb?.devices).toHaveLength(1)
    expect(changed.events.at(-1)).toMatchObject({ type: 'detected', scope: 'usb' })
    f.setSerial(serialResult([])); f.setUsb(outcome([]))
    const recovered = await f.monitor.refresh()
    expect(recovered.error).toBeUndefined()
    expect(recovered.ports).toEqual([])
    expect(recovered.usb?.devices).toEqual([])
  })

  it('keeps native serial discovery functional when USB is unsupported or unavailable', async () => {
    const f = fixture(); f.setSerial(serialResult(['COM3']))
    f.setUsb({ status: 'unsupported', observations: [], message: 'USB inventory is unavailable on this platform.' })
    const unsupported = await f.monitor.refresh()
    expect(unsupported.ports.map(port => port.path)).toEqual(['COM3'])
    expect(unsupported.usb).toMatchObject({ status: 'unsupported', stale: false, devices: [] })
    expect(unsupported.error).toBeUndefined()
    f.backend.usbFor.mockImplementationOnce(() => { throw Error('private failure details') })
    const failure = await f.monitor.refresh()
    expect(failure.usb?.status).toBe('error')
    expect(failure.ports).toEqual(unsupported.ports)
    expect(JSON.stringify(failure)).not.toContain('private failure details')
  })

  it('includes USB changes in snapshot revisions and protects defensive snapshots from observers', async () => {
    const f = fixture(), listener = vi.fn(snapshot => { snapshot.usb.devices.length = 0 })
    f.monitor.subscribe(listener); f.setUsb(outcome([observation()]))
    const first = await f.monitor.refresh()
    expect(first.usb?.devices).toHaveLength(1)
    expect(f.monitor.snapshot().usb?.devices).toHaveLength(1)
    f.setUsb(outcome([observation('private-device-one', { deviceAddress: 5 })]))
    const changed = await f.monitor.refresh()
    expect(changed.revision).toBe(first.revision + 1)
    expect(changed.events.at(-1)).toMatchObject({ type: 'updated', scope: 'usb' })
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('discards stale USB sidecars during hardware events and cleans subscriptions/timers on shutdown', async () => {
    vi.useFakeTimers(); let hardware!: () => void
    const unsubscribe = vi.fn(), f = fixture({ subscribeChanges: listener => { hardware = listener; return unsubscribe } })
    f.monitor.start(); await f.monitor.refresh()
    let finish!: (value: DiscoveryResult) => void
    f.backend.discover.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const listener = vi.fn(); f.monitor.subscribe(listener)
    const pending = f.monitor.refresh(); await Promise.resolve()
    const old = serialResult(); f.bind(old, outcome([observation('private-old', { name: 'Old USB device' })]))
    hardware(); f.setUsb(outcome([observation('private-new', { name: 'Current USB device' })])); finish(old)
    await vi.advanceTimersByTimeAsync(500)
    const current = await pending
    expect(current.usb?.devices.map(device => device.name)).toEqual(['Current USB device'])
    expect(current.events.some(event => event.path === 'Old USB device')).toBe(false)
    expect(listener).toHaveBeenCalledTimes(1)
    f.monitor.dispose(); f.monitor.dispose(); hardware()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(f.backend.dispose).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    await expect(f.monitor.refresh()).rejects.toThrow('disposed')
  })

  it('never accepts late USB discovery after application disposal', async () => {
    const f = fixture(); let finish!: (value: DiscoveryResult) => void
    f.backend.discover.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const listener = vi.fn(); f.monitor.subscribe(listener)
    const pending = f.monitor.refresh(); await Promise.resolve()
    const late = serialResult(); f.bind(late, outcome([observation()]))
    f.monitor.dispose(); finish(late); await pending
    expect(listener).not.toHaveBeenCalled()
    expect(f.backend.usbFor).not.toHaveBeenCalled()
    expect(f.monitor.snapshot().usb).toBeUndefined()
  })
})
