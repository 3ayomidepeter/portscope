import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DiscoveredPort, DiscoveryProviderStatus, DiscoveryResult } from '../../shared/contracts'
import { DeviceMonitor } from './device-monitor'
import type { DeviceIdentity } from './device-identity'

const port = (path = 'COM13', extra: Partial<DiscoveredPort> = {}): DiscoveredPort => ({ path, category: 'usb-modem', transport: 'usb', sources: ['win32-potsmodem'], ...extra })
const providers: DiscoveryProviderStatus[] = [
  { source: 'serialport', status: 'ok' }, { source: 'win32-serialport', status: 'ok' }, { source: 'win32-potsmodem', status: 'ok' },
]
const result = (ports: DiscoveredPort[], outcomes = providers): DiscoveryResult => ({ ports, providers: outcomes, partial: outcomes.some(provider => provider.status !== 'ok'), completedAt: new Date().toISOString() })
const deferred = <T>() => { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const monitors: DeviceMonitor[] = []
const fixture = (options: ConstructorParameters<typeof DeviceMonitor>[1] = {}) => {
  let current = result([])
  let identity = new Map<string, DeviceIdentity>()
  const backend = { discover: vi.fn(async () => current), identitiesFor: vi.fn(() => identity), dispose: vi.fn() }
  const monitor = new DeviceMonitor(backend, { platform: 'win32', ...options }); monitors.push(monitor)
  return { monitor, backend, set: (ports: DiscoveredPort[], outcomes = providers) => { current = result(ports, outcomes) }, identify: (entries: [string, DeviceIdentity][]) => { identity = new Map(entries) } }
}
afterEach(() => { for (const monitor of monitors.splice(0)) monitor.dispose(); vi.useRealTimers() })

describe('DeviceMonitor snapshots and identity', () => {
  it('detects arrival/removal, deduplicates normalized paths, and never repeats unchanged hardware logs', async () => {
    const f = fixture(), listener = vi.fn(); f.monitor.subscribe(listener)
    expect(f.monitor.snapshot()).toMatchObject({ revision: 0, ports: [], completedAt: '' })
    f.set([port('COM3', { category: 'management' }), port('COM13'), port('com13')])
    const first = await f.monitor.refresh()
    expect(first.ports.map(p => p.path)).toEqual(['COM3', 'COM13'])
    expect(first.events.map(event => event.type)).toEqual(['detected', 'detected'])
    expect((await f.monitor.refresh()).revision).toBe(first.revision)
    expect(listener).toHaveBeenCalledTimes(1)
    f.set([port('COM3', { category: 'management' })])
    const removed = await f.monitor.refresh()
    expect(removed.events.at(-1)).toMatchObject({ type: 'removed', path: 'COM13' })
    expect(removed.ports).toHaveLength(1)
    expect(new Set(removed.events.map(event => event.id)).size).toBe(3)
  })

  it('recognizes a reliable reconnect after absence and changed COM number without exposing identity', async () => {
    const f = fixture()
    f.set([port()]); f.identify([['COM13', { instanceId: 'private-instance', reliableId: 'private-unique' }]])
    const first = await f.monitor.refresh(), key = first.ports[0].deviceKey
    f.set([]); f.identify([]); await f.monitor.refresh()
    f.set([port('COM19')]); f.identify([['COM19', { instanceId: 'new-instance', reliableId: 'private-unique' }]])
    const next = await f.monitor.refresh()
    expect(next.ports[0].deviceKey).toBe(key)
    expect(next.events.at(-1)).toMatchObject({ type: 'reconnected', path: 'COM19', previousPath: 'COM13' })
    expect(JSON.stringify(next)).not.toContain('private-')
  })

  it('recognizes a reliable COM reassignment in one snapshot without false removal', async () => {
    const f = fixture()
    f.set([port()]); f.identify([['COM13', { instanceId: 'instance', reliableId: 'unique' }]])
    const first = await f.monitor.refresh()
    f.set([port('COM14')]); f.identify([['COM14', { instanceId: 'instance2', reliableId: 'unique' }]])
    const next = await f.monitor.refresh()
    expect(next.ports[0].deviceKey).toBe(first.ports[0].deviceKey)
    expect(next.events.map(event => event.type)).toEqual(['detected', 'reconnected'])
  })

  it('never identifies reconnection by COM number, name, or VID/PID alone', async () => {
    const f = fixture(), device = port('COM13', { friendlyName: 'Modem', vendorId: '04E8', productId: '6860' })
    f.set([device]); f.identify([['COM13', { instanceId: 'non-unique-instance' }]])
    const first = await f.monitor.refresh()
    f.set([]); await f.monitor.refresh()
    f.set([device]); const next = await f.monitor.refresh()
    expect(next.ports[0].deviceKey).not.toBe(first.ports[0].deviceKey)
    expect(next.events.map(event => event.type)).toEqual(['detected', 'removed', 'detected'])
  })

  it('replaces a different device reusing a COM path and does not update the old inspector key', async () => {
    const f = fixture(); f.set([port()]); f.identify([['COM13', { instanceId: 'first' }]])
    const first = await f.monitor.refresh()
    f.identify([['COM13', { instanceId: 'different' }]])
    const next = await f.monitor.refresh()
    expect(next.ports[0].deviceKey).not.toBe(first.ports[0].deviceKey)
    expect(next.events.map(event => event.type)).toEqual(['detected', 'removed', 'detected'])
    expect(next.events.map(event => event.id)).toEqual([1, 2, 3])
  })

  it('does not reconnect ambiguous identities or identities outside the bounded retention window', async () => {
    vi.useFakeTimers()
    const f = fixture(); f.set([port('COM13'), port('COM14')])
    f.identify([['COM13', { instanceId: 'a', reliableId: 'ambiguous' }], ['COM14', { instanceId: 'b', reliableId: 'ambiguous' }]])
    await f.monitor.refresh(); f.set([]); await f.monitor.refresh()
    f.set([port('COM15')]); f.identify([['COM15', { instanceId: 'c', reliableId: 'ambiguous' }]])
    expect((await f.monitor.refresh()).events.at(-1)?.type).toBe('detected')
    f.set([]); await f.monitor.refresh(); await vi.advanceTimersByTimeAsync(600001)
    f.set([port('COM15')])
    expect((await f.monitor.refresh()).events.at(-1)?.type).toBe('detected')
  })

  it('compares metadata independent of source, conflict and object property ordering', async () => {
    const f = fixture(); f.set([port('COM13', { sources: ['serialport', 'win32-potsmodem'], conflicts: [{ field: 'manufacturer', values: [{ source: 'serialport', value: 'A' }, { source: 'win32-potsmodem', value: 'B' }] }] })])
    const first = await f.monitor.refresh()
    f.set([port('COM13', { sources: ['win32-potsmodem', 'serialport'], conflicts: [{ field: 'manufacturer', values: [{ value: 'B', source: 'win32-potsmodem' }, { value: 'A', source: 'serialport' }] }] })])
    expect((await f.monitor.refresh()).revision).toBe(first.revision)
    f.set([port('COM13', { manufacturer: 'Updated manufacturer' })])
    expect((await f.monitor.refresh()).events.at(-1)).toMatchObject({ type: 'updated', path: 'COM13' })
  })

  it('preserves devices and metadata from failed providers without false removals or repeated logs', async () => {
    const f = fixture()
    f.set([port('COM3', { category: 'management', sources: ['serialport'] }), port('COM13', { friendlyName: 'Modem', sources: ['serialport', 'win32-potsmodem'], status: 'OK' })])
    await f.monitor.refresh()
    const partial = providers.map(p => p.source === 'win32-potsmodem' ? { ...p, status: 'timeout' as const } : p)
    f.set([port('COM3', { category: 'management', sources: ['serialport'] }), port('COM13', { category: 'serial', transport: 'serial', sources: ['serialport'] })], partial)
    const incomplete = await f.monitor.refresh()
    expect(incomplete.ports[1]).toMatchObject({ friendlyName: 'Modem', category: 'usb-modem', status: 'OK', sources: ['serialport', 'win32-potsmodem'] })
    expect(incomplete.stalePaths).toEqual(['COM13'])
    expect(incomplete.events.map(event => event.type)).toEqual(['detected', 'detected', 'discovery-failed'])
    f.set([port('COM3', { category: 'management', sources: ['serialport'] })], partial)
    const absent = await f.monitor.refresh()
    expect(absent.ports).toHaveLength(2)
    expect(absent.events).toEqual(incomplete.events)
    f.set([port('COM3', { category: 'management', sources: ['serialport'] })])
    expect((await f.monitor.refresh()).events.at(-1)).toMatchObject({ type: 'removed', path: 'COM13' })
  })

  it('retains devices on complete failure, sanitizes errors, and recovers without false reconnection', async () => {
    const f = fixture(); f.set([port()]); const first = await f.monitor.refresh()
    f.backend.discover.mockRejectedValueOnce(Error('private identifier')).mockRejectedValueOnce(Error('private identifier'))
    const failed = await f.monitor.refresh()
    expect(failed.ports).toEqual(first.ports)
    expect(failed.stalePaths).toEqual(['COM13'])
    expect(failed.completedAt).toBe(first.completedAt)
    expect(failed.error).toContain('unverified')
    expect(JSON.stringify(failed)).not.toContain('private identifier')
    expect((await f.monitor.refresh()).events).toEqual(failed.events)
    const recovered = await f.monitor.refresh()
    expect(recovered.error).toBeUndefined()
    expect(recovered.stalePaths).toEqual([])
    expect(recovered.ports[0].deviceKey).toBe(first.ports[0].deviceKey)
    expect(recovered.events.filter(event => event.type === 'reconnected')).toHaveLength(0)
  })

  it('does not mistake a provider identity namespace change for physical removal or replacement', async () => {
    const f = fixture(), device = port('COM13', { sources: ['serialport', 'win32-potsmodem'] })
    f.set([device]); f.identify([['COM13', { instanceId: 'cim-instance', reliableId: 'cim-unique', origin: 'cim' }]])
    const original = await f.monitor.refresh()
    f.set([port('COM13', { sources: ['serialport'] })], providers.map(p => p.source === 'win32-potsmodem' ? { ...p, status: 'error' as const } : p))
    f.identify([['COM13', { instanceId: 'native-serial', reliableId: 'native-unique', origin: 'native' }]])
    const partial = await f.monitor.refresh()
    expect(partial.ports[0].deviceKey).toBe(original.ports[0].deviceKey)
    expect(partial.events.map(event => event.type)).toEqual(['detected', 'discovery-failed'])
    f.set([device]); f.identify([['COM13', { instanceId: 'cim-instance', reliableId: 'cim-unique', origin: 'cim' }]])
    const recovered = await f.monitor.refresh()
    expect(recovered.ports[0].deviceKey).toBe(original.ports[0].deviceKey)
    expect(recovered.events).toEqual(partial.events)
    f.identify([['COM13', { instanceId: 'different-cim-instance', reliableId: 'other-unique', origin: 'cim' }]])
    const replacement = await f.monitor.refresh()
    expect(replacement.events.slice(-2).map(event => event.type)).toEqual(['removed', 'detected'])
  })

  it('compares reliable identities within their evidence namespace and does not retain missing uniqueness evidence', async () => {
    const f = fixture(); f.set([port()])
    f.identify([['COM13', { instanceId: 'same-instance', origin: 'cim', reliableId: 'pnp-unique', reliableOrigin: 'cim' }]])
    const original = await f.monitor.refresh()
    f.identify([['COM13', { instanceId: 'same-instance', origin: 'cim', reliableId: 'serial-unique', reliableOrigin: 'native' }]])
    expect((await f.monitor.refresh()).events).toEqual(original.events)
    f.identify([['COM13', { instanceId: 'same-instance', origin: 'cim', reliableId: 'pnp-unique', reliableOrigin: 'cim' }]])
    expect((await f.monitor.refresh()).events).toEqual(original.events)
    f.identify([['COM13', { instanceId: 'same-instance', origin: 'cim' }]])
    expect((await f.monitor.refresh()).ports[0].deviceKey).toBe(original.ports[0].deviceKey)
    f.set([]); await f.monitor.refresh()
    f.set([port('COM19')]); f.identify([['COM19', { instanceId: 'new-instance', origin: 'cim', reliableId: 'pnp-unique', reliableOrigin: 'cim' }]])
    const reconnected = await f.monitor.refresh()
    expect(reconnected.ports[0].deviceKey).not.toBe(original.ports[0].deviceKey)
    expect(reconnected.events.at(-1)?.type).toBe('detected')
  })

  it('returns defensive snapshots and isolates subscribers while bounding event retention', async () => {
    const f = fixture(), observer = vi.fn()
    f.monitor.subscribe(snapshot => { snapshot.ports.length = 0; throw Error('observer failure') })
    const unsubscribe = f.monitor.subscribe(observer)
    for (let index = 0; index < 110; index++) { f.set(index % 2 === 0 ? [port()] : []); await f.monitor.refresh() }
    expect(f.monitor.snapshot().events).toHaveLength(100)
    expect(observer).toHaveBeenCalledTimes(110)
    unsubscribe(); f.set([port()]); await f.monitor.refresh()
    const copy = f.monitor.snapshot(); copy.ports.length = 0; copy.events.length = 0
    expect(f.monitor.snapshot().ports).toHaveLength(1)
    expect(f.monitor.snapshot().events).toHaveLength(100)
    expect(observer).toHaveBeenCalledTimes(110)
  })
})

describe('DeviceMonitor scheduling and shutdown', () => {
  it('coalesces manual refresh with automatic startup and never overlaps queries', async () => {
    vi.useFakeTimers(); const scan = deferred<DiscoveryResult>(), f = fixture()
    f.backend.discover.mockReturnValueOnce(scan.promise)
    f.monitor.start(); const first = f.monitor.refresh(), second = f.monitor.refresh()
    expect(first).toBe(second)
    await Promise.resolve(); expect(f.backend.discover).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10000)
    expect(f.backend.discover).toHaveBeenCalledTimes(1)
    scan.resolve(result([port()])); await first
    await vi.advanceTimersByTimeAsync(9999); expect(f.backend.discover).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1); expect(f.backend.discover).toHaveBeenCalledTimes(2)
  })

  it('debounces rapid unplug/replug, discards stale in-flight snapshots and performs one settling pass', async () => {
    vi.useFakeTimers(); let hardware!: () => void
    const f = fixture({ subscribeChanges: listener => { hardware = listener; return vi.fn() } })
    f.monitor.start(); await f.monitor.refresh()
    const slow = deferred<DiscoveryResult>(); f.backend.discover.mockReturnValueOnce(slow.promise)
    const listener = vi.fn(); f.monitor.subscribe(listener)
    const request = f.monitor.refresh(); await Promise.resolve()
    hardware(); await vi.advanceTimersByTimeAsync(100); hardware(); await vi.advanceTimersByTimeAsync(100); hardware()
    f.set([port('COM19')]); slow.resolve(result([port('COM13')]))
    await vi.advanceTimersByTimeAsync(499)
    expect(f.backend.discover).toHaveBeenCalledTimes(2)
    expect(listener).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    const snapshot = await request
    expect(snapshot.ports.map(p => p.path)).toEqual(['COM19'])
    expect(snapshot.events.map(event => event.path)).toEqual(['COM19'])
    expect(snapshot.monitoring).toBe('native')
    expect(f.backend.discover).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1500)
    expect(f.backend.discover).toHaveBeenCalledTimes(4)
    expect(listener).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(29999); expect(f.backend.discover).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(1); expect(f.backend.discover).toHaveBeenCalledTimes(5)
  })

  it('coalesces native event bursts before scanning and falls back when native subscription fails', async () => {
    vi.useFakeTimers(); let hardware!: () => void
    const f = fixture({ subscribeChanges: listener => { hardware = listener; return vi.fn() } })
    f.monitor.start(); await f.monitor.refresh()
    for (let i = 0; i < 5; i++) { hardware(); await vi.advanceTimersByTimeAsync(100) }
    expect(f.backend.discover).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(400); expect(f.backend.discover).toHaveBeenCalledTimes(2)
    const fallback = fixture({ subscribeChanges: () => { throw Error('hook unavailable') } })
    fallback.monitor.start(); await fallback.monitor.refresh()
    expect(fallback.monitor.snapshot().monitoring).toBe('polling')
    await vi.advanceTimersByTimeAsync(10000); expect(fallback.backend.discover).toHaveBeenCalledTimes(2)
  })

  it.each(['darwin', 'linux'] as const)('uses low-cost periodic backend discovery on %s', async platform => {
    vi.useFakeTimers(); const f = fixture({ platform })
    f.set([port('/dev/ttyUSB0', { sources: ['serialport'] })])
    f.monitor.start(); await f.monitor.refresh()
    await vi.advanceTimersByTimeAsync(4999); expect(f.backend.discover).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1); expect(f.backend.discover).toHaveBeenCalledTimes(2)
    expect(f.monitor.snapshot().ports[0].path).toBe('/dev/ttyUSB0')
  })

  it('disposes native subscription, backend, listeners and all timers on application shutdown', async () => {
    vi.useFakeTimers(); let hardware!: () => void; const unsubscribe = vi.fn()
    const f = fixture({ subscribeChanges: listener => { hardware = listener; return unsubscribe } }), observer = vi.fn()
    f.monitor.subscribe(observer); f.monitor.start(); await f.monitor.refresh()
    hardware(); await vi.advanceTimersByTimeAsync(500); await f.monitor.refresh()
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    f.monitor.dispose(); f.monitor.dispose(); hardware()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(f.backend.dispose).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    await expect(f.monitor.refresh()).rejects.toThrow('disposed')
    const calls = observer.mock.calls.length
    await vi.advanceTimersByTimeAsync(30000); expect(observer).toHaveBeenCalledTimes(calls)
  })

  it('does not publish late results after disposal and cancels a pending debounce wait', async () => {
    vi.useFakeTimers(); let hardware!: () => void
    const f = fixture({ subscribeChanges: listener => { hardware = listener; return vi.fn() } })
    f.monitor.start(); await f.monitor.refresh(); const observer = vi.fn(); f.monitor.subscribe(observer)
    const slow = deferred<DiscoveryResult>(); f.backend.discover.mockReturnValueOnce(slow.promise)
    const pending = f.monitor.refresh(); await Promise.resolve(); hardware(); slow.resolve(result([port()]))
    await vi.advanceTimersByTimeAsync(1)
    f.monitor.dispose(); await pending
    expect(observer).not.toHaveBeenCalled()
    expect(f.monitor.snapshot().ports).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})
