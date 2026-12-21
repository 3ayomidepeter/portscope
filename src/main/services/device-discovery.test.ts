import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDeviceDiscovery, normalizePortPath } from './device-discovery'
import type { PortInfo } from '../../shared/contracts'
import type { WindowsCimResult } from './windows-cim'

const cim = (): WindowsCimResult => ({
  serialPorts: { ok: true, devices: [
    { DeviceID: 'COM3', Name: 'Intel(R) Active Management Technology - SOL (COM3)', Status: 'OK' },
    { DeviceID: 'COM13', Name: 'SAMSUNG Mobile USB Modem', Status: 'OK', PNPDeviceID: 'USB\\VID_04E8&PID_6860&MI_03\\private-instance' },
  ] },
  modems: { ok: true, devices: [{ AttachedTo: 'com13', Name: 'SAMSUNG Mobile USB Modem', Status: 'OK', PNPDeviceID: 'USB\\VID_04E8&PID_6860&MI_03\\private-instance' }] },
})
const native = async () => [{ path: 'COM3', manufacturer: 'Intel', friendlyName: 'Intel(R) Active Management Technology - SOL (COM3)' }]
const emptyCim = (): WindowsCimResult => ({ serialPorts: { ok: true, devices: [] }, modems: { ok: true, devices: [] } })
afterEach(() => vi.useRealTimers())

describe('multi-source discovery', () => {
  it('merges native COM3 with CIM COM3 and COM13 without inventing hardware metadata', async () => {
    const service = createDeviceDiscovery({ platform: 'win32', serialList: native, cimList: async () => cim(), now: () => new Date('2026-01-02T03:04:05Z') })
    const result = await service.discover()
    expect(result.ports).toEqual([
      { path: 'COM3', manufacturer: 'Intel', friendlyName: 'Intel(R) Active Management Technology - SOL (COM3)', category: 'management', transport: 'serial', status: 'OK', sources: ['serialport', 'win32-serialport'] },
      { path: 'COM13', friendlyName: 'SAMSUNG Mobile USB Modem', category: 'usb-modem', transport: 'usb', status: 'OK', vendorId: '04E8', productId: '6860', sources: ['win32-serialport', 'win32-potsmodem'] },
    ])
    expect(result.partial).toBe(false)
    expect(result.providers.every(p => p.status === 'ok')).toBe(true)
    expect(result.completedAt).toBe('2026-01-02T03:04:05.000Z')
    expect(JSON.stringify(result)).not.toMatch(/private-instance|PNPDeviceID|serialNumber|0414/)
  })

  it('deduplicates case-insensitive Windows paths and keeps metadata from duplicate rows', async () => {
    const service = createDeviceDiscovery({ platform: 'win32', serialList: async () => [{ path: ' com3 ', manufacturer: 'Intel' }, { path: '\\\\.\\COM3', friendlyName: 'Management interface' }, { path: 'COM3' }], cimList: async () => emptyCim() })
    const result = await service.discover()
    expect(result.ports).toEqual([{ path: 'COM3', manufacturer: 'Intel', friendlyName: 'Management interface', category: 'management', transport: 'serial', sources: ['serialport'] }])
    for (const value of ['', 'COM13; arbitrary', 'LPT1', 'COM0', 'http://host']) expect(normalizePortPath(value, 'win32')).toBeUndefined()
    const longPath = '/dev/' + 'a'.repeat(300)
    expect(normalizePortPath(longPath, 'linux')).toBe(longPath)
    expect(normalizePortPath('/dev/bad\0name', 'linux')).toBeUndefined()
  })

  it('records conflicting evidence with deterministic precedence while retaining alternative values', async () => {
    const service = createDeviceDiscovery({ platform: 'win32', serialList: async () => [{ path: 'COM13', friendlyName: 'Native label', vendorId: '1234', productId: '5678', manufacturer: 'Maker' }], cimList: async () => cim() })
    const port = (await service.discover()).ports.find(p => p.path === 'COM13')!
    expect(port).toMatchObject({ friendlyName: 'SAMSUNG Mobile USB Modem', manufacturer: 'Maker', vendorId: '04E8', productId: '6860' })
    expect(port.conflicts?.find(c => c.field === 'vendorId')?.values).toContainEqual({ source: 'serialport', value: '1234' })
    expect(port.conflicts?.map(c => c.field)).toEqual(['friendlyName', 'vendorId', 'productId'])
  })

  it('handles missing metadata and does not label a non-USB modem as USB', async () => {
    const service = createDeviceDiscovery({ platform: 'win32', serialList: async () => [{ path: 'COM8' }], cimList: async () => ({ serialPorts: { ok: true, devices: [{}] }, modems: { ok: true, devices: [{ AttachedTo: 'COM9' }, { AttachedTo: 'COM10', PNPDeviceID: 'PCI\\VEN_8086&DEV_ABCD' }] } }) })
    const result = await service.discover()
    expect(result.ports).toEqual([
      { path: 'COM8', category: 'serial', transport: 'serial', sources: ['serialport'] },
      { path: 'COM9', category: 'unknown', transport: 'serial', sources: ['win32-potsmodem'] },
      { path: 'COM10', category: 'unknown', transport: 'serial', sources: ['win32-potsmodem'] },
    ])
  })

  it('preserves CIM devices when native loading fails and recovers on refresh', async () => {
    const serialList = vi.fn().mockRejectedValueOnce(Error('native binding failed')).mockImplementation(native)
    const service = createDeviceDiscovery({ platform: 'win32', serialList, cimList: async () => cim() })
    const partial = await service.discover()
    expect(partial.ports.map(p => p.path)).toEqual(['COM3', 'COM13'])
    expect(partial.partial).toBe(true)
    expect(partial.providers[0]).toMatchObject({ source: 'serialport', status: 'error' })
    expect((await service.discover()).partial).toBe(false)
  })

  it('preserves native devices on CIM failure and reports a partial empty list distinctly', async () => {
    const service = createDeviceDiscovery({ platform: 'win32', serialList: vi.fn().mockImplementationOnce(native).mockResolvedValue([]), cimList: async () => { throw Error('permission denied private-id') } })
    const result = await service.discover()
    expect(result.ports.map(p => p.path)).toEqual(['COM3'])
    expect(result.providers.map(p => p.status)).toEqual(['ok', 'error', 'error'])
    expect(JSON.stringify(result)).not.toContain('private-id')
    expect(await service.discover()).toMatchObject({ ports: [], partial: true })
  })

  it('keeps each CIM class independent and rejects total failure', async () => {
    const classFailure: WindowsCimResult = { ...cim(), serialPorts: { ok: false, error: { code: 'query-failed', message: 'unavailable' } } }
    const service = createDeviceDiscovery({ platform: 'win32', serialList: async () => { throw Error('no native') }, cimList: async () => classFailure })
    expect((await service.discover()).ports.map(p => p.path)).toEqual(['COM13'])
    const failed = createDeviceDiscovery({ platform: 'win32', serialList: async () => { throw Error('no native') }, cimList: async () => { throw Error('no CIM') } })
    await expect(failed.discover()).rejects.toThrow('All discovery providers are unavailable')
  })

  it('coalesces simultaneous requests and removes disappeared devices on the next snapshot', async () => {
    const serialList = vi.fn(native), cimList = vi.fn().mockResolvedValueOnce(cim()).mockResolvedValue(emptyCim())
    const service = createDeviceDiscovery({ platform: 'win32', serialList, cimList })
    const first = service.discover(), same = service.discover()
    expect(first).toBe(same)
    expect((await first).ports).toHaveLength(2)
    expect(serialList).toHaveBeenCalledTimes(1)
    expect(cimList).toHaveBeenCalledTimes(1)
    expect((await service.discover()).ports.map(p => p.path)).toEqual(['COM3'])
  })

  it('bounds discovery time, cancels CIM work and never accepts its late devices', async () => {
    vi.useFakeTimers()
    let finish!: (value: WindowsCimResult) => void
    const cimList = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValue(emptyCim())
    const service = createDeviceDiscovery({ platform: 'win32', serialList: native, cimList, timeoutMs: 10 })
    const first = service.discover()
    await vi.advanceTimersByTimeAsync(10)
    const result = await first
    expect(result.providers.map(p => p.status)).toEqual(['ok', 'timeout', 'timeout'])
    expect(cimList.mock.calls[0][0].aborted).toBe(true)
    finish(cim())
    expect((await service.discover()).ports.map(p => p.path)).toEqual(['COM3'])
    expect(result.ports.map(p => p.path)).toEqual(['COM3'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not overlap a native query even after timeout and retries after settlement', async () => {
    vi.useFakeTimers()
    let finish!: (value: PortInfo[]) => void
    const serialList = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValue([])
    const service = createDeviceDiscovery({ platform: 'win32', serialList, cimList: async () => emptyCim(), timeoutMs: 10 })
    const first = service.discover()
    await vi.advanceTimersByTimeAsync(10)
    expect((await first).providers[0].status).toBe('timeout')
    const next = service.discover()
    await vi.advanceTimersByTimeAsync(10)
    await next
    expect(serialList).toHaveBeenCalledTimes(1)
    finish([{ path: 'COM15' }]); await Promise.resolve(); await Promise.resolve()
    expect((await service.discover()).ports).toEqual([])
    expect(serialList).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never attaches a new scan to the old native snapshot after a timeout', async () => {
    vi.useFakeTimers()
    let finishOld!: (value: PortInfo[]) => void
    let finishCim!: (value: WindowsCimResult) => void
    const serialList = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve })).mockResolvedValue([])
    const cimList = vi.fn().mockResolvedValueOnce(emptyCim()).mockImplementationOnce(() => new Promise(resolve => { finishCim = resolve })).mockResolvedValue(emptyCim())
    const service = createDeviceDiscovery({ platform: 'win32', serialList, cimList, timeoutMs: 10 })
    const first = service.discover()
    await vi.advanceTimersByTimeAsync(10); await first
    const next = service.discover()
    await Promise.resolve()
    finishOld([{ path: 'COM13' }]); finishCim(emptyCim())
    const result = await next
    expect(result.ports).toEqual([])
    expect(result.providers[0].status).toBe('timeout')
    expect((await service.discover()).ports).toEqual([])
    expect(serialList).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('disposes pending scans, cancels child work and clears timers', async () => {
    vi.useFakeTimers()
    const cimList = vi.fn().mockImplementation(() => new Promise(() => {}))
    const service = createDeviceDiscovery({ platform: 'win32', serialList: () => new Promise(() => {}), cimList })
    const scan = service.discover()
    await Promise.resolve()
    service.dispose()
    await expect(scan).rejects.toThrow('Discovery cancelled')
    expect(cimList.mock.calls[0][0].aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    await expect(service.discover()).rejects.toThrow('disposed')
  })

  it.each(['darwin', 'linux'] as const)('preserves case-sensitive native paths on %s and never calls CIM', async platform => {
    const cimList = vi.fn()
    const service = createDeviceDiscovery({ platform, serialList: async () => [{ path: '/dev/tty.usbA' }, { path: '/dev/tty.usba' }], cimList })
    const result = await service.discover()
    expect(result.ports).toHaveLength(2)
    expect(result.providers).toEqual([{ source: 'serialport', status: 'ok' }])
    expect(cimList).not.toHaveBeenCalled()
  })
})
