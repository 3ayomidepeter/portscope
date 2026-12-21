import { describe, expect, it } from 'vitest'
import { cimIdentity, collectNativeIdentity, nativeIdentity, type DeviceIdentity } from './device-identity'
import { createDiscovery } from './discovery'
import { createDeviceDiscovery } from './device-discovery'

describe('main-only device identity', () => {
  it('never treats COM path, model or a location-derived PNP instance as a reliable reconnect identity', () => {
    expect(nativeIdentity({ vendorId: '04e8', productId: '6860' })).toBeUndefined()
    expect(cimIdentity({ PNPDeviceID: 'USB\\VID_04E8&PID_6860\\7&LOCATION' })).toEqual({ instanceId: 'USB\\VID_04E8&PID_6860\\7&LOCATION', origin: 'cim' })
    expect(cimIdentity({ PNPDeviceID: 'USB\\VID_04E8&PID_6860\\unit', UniqueId: true })).toMatchObject({ reliableId: 'USB\\VID_04E8&PID_6860\\UNIT' })
    for (const serialNumber of ['', '0', '000000', 'unknown', 'none', 'n/a']) expect(nativeIdentity({ serialNumber, vendorId: '04e8', productId: '6860' })).toBeUndefined()
  })
  it('invalidates contradictory native identity rows instead of associating the last device', () => {
    const identities = new Map<string, DeviceIdentity>(), conflicts = new Set<string>()
    collectNativeIdentity(identities, conflicts, 'COM3', { instanceId: 'unit-a' })
    collectNativeIdentity(identities, conflicts, 'COM3', { instanceId: 'unit-a' })
    expect(identities.size).toBe(1)
    collectNativeIdentity(identities, conflicts, 'COM3', { instanceId: 'unit-b' })
    collectNativeIdentity(identities, conflicts, 'COM3', { instanceId: 'unit-a' })
    expect(identities.size).toBe(0)
  })
  it('retains a native serial number only in an optional main-process observer', async () => {
    let evidence: unknown
    const list = createDiscovery(async () => [{ path: 'COM3', serialNumber: 'private-serial', vendorId: '1234', productId: '5678' }], raw => { evidence = nativeIdentity(raw[0]) })
    const ports = await list()
    expect(evidence).toMatchObject({ reliableId: expect.any(String) })
    expect(JSON.stringify(ports)).not.toContain('private-serial')
  })
  it('keeps CIM identity in snapshot-specific sidecars, outside shared snapshots and logs', async () => {
    const discovery = createDeviceDiscovery({ platform: 'win32', serialList: async () => [], cimList: async () => ({ serialPorts: { ok: true, devices: [] }, modems: { ok: true, devices: [{ AttachedTo: 'COM13', PNPDeviceID: 'USB\\VID_04E8&PID_6860\\private-serial', UniqueId: true }] } }) })
    const result = await discovery.discover()
    expect(discovery.identitiesFor(result).get('COM13')).toMatchObject({ reliableId: expect.stringContaining('PRIVATE-SERIAL') })
    expect(JSON.stringify(result)).not.toMatch(/private-serial|PRIVATE-SERIAL|UniqueId|reliableId|instanceId/)
    expect(discovery.identitiesFor({ ...result }).size).toBe(0)
  })
  it('rejects conflicting PNP identities for the same port', async () => {
    const discovery = createDeviceDiscovery({ platform: 'win32', serialList: async () => [], cimList: async () => ({ serialPorts: { ok: true, devices: [{ DeviceID: 'COM13', PNPDeviceID: 'USB\\a', UniqueId: true }] }, modems: { ok: true, devices: [{ AttachedTo: 'COM13', PNPDeviceID: 'USB\\b', UniqueId: true }] } }) })
    const result = await discovery.discover()
    expect(discovery.identitiesFor(result).size).toBe(0)
  })
})
