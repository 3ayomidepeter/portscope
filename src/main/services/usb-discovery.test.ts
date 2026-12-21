import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUsbDiscovery, normalizeUsbInventory } from './usb-discovery'
import type { UsbInventory, UsbInventoryNode } from './usb-types'

const device = (id: string, extra: Partial<UsbInventoryNode> = {}): UsbInventoryNode => ({ id, kind: 'device', vendorId: '1234', productId: 'ABCD', ...extra })
const fn = (id: string, parentId: string, extra: Partial<UsbInventoryNode> = {}): UsbInventoryNode => ({ id, parentId, kind: 'function', ...extra })
const inventory = (nodes: UsbInventoryNode[], extra: Partial<UsbInventory> = {}): UsbInventory => ({ source: 'windows-pnp', status: 'ok', nodes, ...extra })
afterEach(() => vi.useRealTimers())

describe('USB metadata and OS composite mapping', () => {
  it('normalizes descriptors and driver metadata without exposing OS identity or unreported fields', () => {
    const result = normalizeUsbInventory(inventory([device('USB\\private-serial', { name: '  Composite  ', vendorId: 'abcd', revision: '0414', deviceClass: 239, deviceSubclass: 2, deviceProtocol: 1, driver: { name: 'usbccgp', provider: ' Microsoft ', version: '1.0', inf: 'usb.inf' } })]))
    expect(result.observations[0].device).toEqual({ name: 'Composite', vendorId: 'ABCD', productId: 'ABCD', revision: '0414', deviceClass: 239, deviceSubclass: 2, deviceProtocol: 1, driver: { name: 'usbccgp', provider: 'Microsoft', version: '1.0', inf: 'usb.inf' }, source: 'windows-pnp', classification: 'device', interfaces: [], serialPorts: [] })
    expect(JSON.stringify(result.observations.map(row => row.device))).not.toMatch(/private-serial|instanceId|parentId|serialNumber/)
    expect(result.observations[0].device.busNumber).toBeUndefined()
    expect(result.observations[0].device.deviceAddress).toBeUndefined()
  })
  it('maps nonstandard modem functions to the exact physical parent and serial CIM instance', () => {
    const result = normalizeUsbInventory(inventory([device('USB\\unit-a', { composite: true }), fn('USB\\unit-a&MODEM', 'USB\\unit-a', { name: 'Mobile modem', osClass: 'Modem', interfaceClass: 2 }), fn('USB\\unit-a&MTP', 'USB\\unit-a')]), [{ path: ' com13 ', instanceId: 'usb\\unit-a&modem' }])
    expect(result.status).toBe('ok')
    expect(result.observations).toHaveLength(1)
    expect(result.observations[0].device).toMatchObject({ classification: 'composite', serialPorts: ['COM13'], interfaces: expect.arrayContaining([expect.objectContaining({ name: 'Mobile modem', serialPorts: ['COM13'] })]) })
    expect(result.observations[0].device.interfaces).toHaveLength(2)
    expect(result.observations[0].device.interfaces.every(row => row.interfaceNumber === undefined)).toBe(true)
  })
  it('preserves independent devices with identical VID/PID and never associates an unrelated serial device', () => {
    const result = normalizeUsbInventory(inventory([device('unit-a'), device('unit-b'), fn('modem-a', 'unit-a'), fn('modem-b', 'unit-b')]), [{ path: 'COM13', instanceId: 'modem-a' }, { path: 'COM14', instanceId: 'modem-b' }, { path: 'COM3', instanceId: 'unrelated-management' }])
    expect(result.observations).toHaveLength(2)
    expect(result.observations.map(row => row.device.serialPorts)).toEqual([['COM13'], ['COM14']])
    expect(JSON.stringify(result.observations)).not.toContain('COM3')
  })
  it('retains exact private function identities independently of descriptor equality and provider order', () => {
    const nodes = [device('unit'), fn('private-function-b', 'unit'), fn('private-function-a', 'unit')]
    const first = normalizeUsbInventory(inventory(nodes)), reversed = normalizeUsbInventory(inventory([...nodes].reverse()))
    expect(reversed).toEqual(first)
    expect(first.observations[0].interfaceInstances).toEqual([
      { instanceId: 'windows-pnp:PRIVATE-FUNCTION-A', info: { kind: 'function', serialPorts: [] } },
      { instanceId: 'windows-pnp:PRIVATE-FUNCTION-B', info: { kind: 'function', serialPorts: [] } },
    ])
    expect(first.observations[0].device.interfaces).toHaveLength(2)
    expect(JSON.stringify(first.observations[0].device)).not.toMatch(/PRIVATE|instanceId|interfaceInstances/)
  })
  it('keeps physical devices behind hubs separate and follows multilevel function ancestry', () => {
    const result = normalizeUsbInventory(inventory([device('hub', { deviceClass: 9 }), device('phone', { parentId: 'hub' }), fn('function', 'phone'), fn('modem', 'function')]), [{ path: 'COM13', instanceId: 'modem' }])
    expect(result.observations).toHaveLength(2)
    expect(result.observations.find(row => row.device.classification === 'hub')?.device.serialPorts).toEqual([])
    const phone = result.observations.find(row => row.device.classification !== 'hub')!.device
    expect(phone.serialPorts).toEqual(['COM13'])
    expect(phone.interfaces.every(row => row.serialPorts[0] === 'COM13')).toBe(true)
  })
  it('deduplicates repeated nodes and paths while keeping distinct interface numbers and alternate settings', () => {
    const parent = device('/sys/usb/1-2')
    const first = fn('if0', parent.id, { kind: 'interface', interfaceNumber: 0, alternateSetting: 0, interfaceClass: 2, interfaceSubclass: 2, interfaceProtocol: 1, serialPorts: ['/dev/ttyACM0', '/dev/ttyACM0'] })
    const result = normalizeUsbInventory(inventory([parent, parent, first, first, fn('if1', parent.id, { kind: 'interface', interfaceNumber: 1, interfaceClass: 10 })], { source: 'linux-sysfs' }))
    expect(result.observations).toHaveLength(1)
    expect(result.observations[0].device.interfaces).toHaveLength(2)
    expect(result.observations[0].device.interfaces[0]).toMatchObject({ interfaceNumber: 0, alternateSetting: 0, interfaceClass: 2, interfaceSubclass: 2, interfaceProtocol: 1 })
    expect(result.observations[0].device.serialPorts).toEqual(['/dev/ttyACM0'])
  })
  it('omits invalid/missing metadata instead of inventing descriptors or interface numbers', () => {
    const result = normalizeUsbInventory(inventory([device('unit', { vendorId: 'unknown', productId: undefined, revision: 'garbage', deviceClass: -1, deviceSubclass: 256, deviceProtocol: NaN, deviceAddress: 128, busNumber: 2.5 }), fn('function', 'unit', { interfaceNumber: -1 })]))
    expect(result.observations[0].device).toEqual({ source: 'windows-pnp', classification: 'device', interfaces: [{ kind: 'function', serialPorts: [] }], serialPorts: [] })
  })
  it('merges missing duplicate metadata deterministically and flags conflicting evidence', () => {
    const nodes = [device('unit', { name: 'Device B', manufacturer: 'Maker' }), device('unit', { name: 'Device A', revision: '0414' }), device('unit')]
    const first = normalizeUsbInventory(inventory(nodes)), second = normalizeUsbInventory(inventory([...nodes].reverse()))
    expect(first).toEqual(second)
    expect(first.status).toBe('partial')
    expect(first.observations[0].device).toMatchObject({ name: 'Device A', manufacturer: 'Maker', revision: '0414' })
  })
  it('does not guess ancestry for orphaned, cyclic or conflicting parent relationships', () => {
    const result = normalizeUsbInventory(inventory([device('parent'), fn('orphan', 'missing'), fn('cycle-a', 'cycle-b'), fn('cycle-b', 'cycle-a'), fn('conflict', 'parent'), fn('conflict', 'other')] ), [{ path: 'COM13', instanceId: 'orphan' }])
    expect(result.status).toBe('partial')
    expect(result.observations).toHaveLength(1)
    expect(result.observations[0].device.interfaces).toEqual([])
    expect(result.observations[0].device.serialPorts).toEqual([])
  })
  it('accepts empty inventories for confirmed disconnection', () => {
    expect(normalizeUsbInventory(inventory([]))).toEqual({ status: 'ok', observations: [] })
  })
})

describe('USB discovery lifecycle', () => {
  it('coalesces callers, recovers from provider failure and disposes without leaking raw errors', async () => {
    const provider = vi.fn().mockRejectedValueOnce(Error('secret-instance')).mockResolvedValue(inventory([device('unit')]))
    const service = createUsbDiscovery({ provider })
    const first = service.discover(), duplicate = service.discover()
    expect(duplicate).toBe(first)
    expect(await first).toMatchObject({ status: 'error', observations: [] })
    expect(JSON.stringify(await first)).not.toContain('secret-instance')
    expect(await service.discover()).toMatchObject({ status: 'ok', observations: [expect.any(Object)] })
    service.dispose(); service.dispose()
    await expect(service.discover()).rejects.toThrow('disposed')
  })
  it('bounds timeouts, prevents overlap with an uncooperative old query and ignores its late data', async () => {
    vi.useFakeTimers()
    let finish!: (value: UsbInventory) => void
    const provider = vi.fn().mockImplementationOnce(() => new Promise<UsbInventory>(resolve => { finish = resolve })).mockResolvedValue(inventory([]))
    const service = createUsbDiscovery({ provider, timeoutMs: 10 })
    const first = service.discover()
    await vi.advanceTimersByTimeAsync(10)
    expect(await first).toMatchObject({ status: 'error' })
    expect(await service.discover()).toMatchObject({ status: 'error' })
    expect(provider).toHaveBeenCalledTimes(1)
    finish(inventory([device('late')])); await Promise.resolve(); await Promise.resolve()
    expect(await service.discover()).toMatchObject({ status: 'ok', observations: [] })
    expect(vi.getTimerCount()).toBe(0)
    service.dispose()
  })
  it('aborts active work and clears timers on shutdown', async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    const service = createUsbDiscovery({ provider: passed => { signal = passed; return new Promise(() => {}) } })
    const pending = service.discover(); await Promise.resolve(); service.dispose()
    expect(signal?.aborted).toBe(true)
    expect(await pending).toMatchObject({ status: 'error' })
    expect(vi.getTimerCount()).toBe(0)
  })
})
