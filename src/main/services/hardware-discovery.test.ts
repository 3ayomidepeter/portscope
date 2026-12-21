import { describe, expect, it, vi } from 'vitest'
import { createHardwareDiscovery } from './hardware-discovery'
import type { DiscoveryResult } from '../../shared/contracts'

const result: DiscoveryResult = { ports: [], providers: [{ source: 'serialport', status: 'ok' }], partial: false, completedAt: '2026-01-01T00:00:00Z' }
function fixture() {
  const serial = { discover: vi.fn().mockResolvedValue(result), identitiesFor: vi.fn(() => new Map([['COM13', { instanceId: 'private-pnp', origin: 'cim' as const }], ['COM3', { instanceId: 'native-private', origin: 'native' as const }]])), dispose: vi.fn() }
  const usb = { discover: vi.fn().mockResolvedValue({ status: 'ok', observations: [] }), dispose: vi.fn() }
  return { serial, usb, service: createHardwareDiscovery({ platform: 'win32', serial, usb }) }
}
describe('shared serial/USB discovery coordinator', () => {
  it('shares one monitor operation, passes exact private CIM identity and exposes only a USB sidecar', async () => {
    const f = fixture(), first = f.service.discover(), second = f.service.discover()
    expect(first).toBe(second)
    const snapshot = await first
    expect(await f.usb.discover.mock.calls[0][0]).toEqual([{ path: 'COM13', instanceId: 'private-pnp' }])
    expect(JSON.stringify(snapshot)).not.toMatch(/private|observations/)
    expect(f.service.usbFor(snapshot)).toMatchObject({ status: 'ok' })
    expect(f.service.identitiesFor(snapshot).get('COM13')?.instanceId).toBe('private-pnp')
    expect(f.serial.discover).toHaveBeenCalledOnce()
    f.service.dispose()
  })
  it('preserves USB discovery when every serial provider fails and serial when USB fails', async () => {
    const f = fixture(); f.serial.discover.mockRejectedValueOnce(Error('raw serial failure'))
    const failedSerial = await f.service.discover()
    expect(failedSerial.providers.every(provider => provider.status === 'error')).toBe(true)
    expect(failedSerial.completedAt).toBe('')
    expect(f.service.usbFor(failedSerial).status).toBe('ok')
    expect(await f.usb.discover.mock.calls[0][0]).toEqual([])
    f.usb.discover.mockRejectedValueOnce(Error('raw USB failure'))
    const failedUsb = await f.service.discover()
    expect(failedUsb).toBe(result)
    expect(f.service.usbFor(failedUsb)).toMatchObject({ status: 'error', observations: [] })
    f.service.dispose()
  })
  it('isolates synchronous provider failures as well as promise rejections', async () => {
    const f = fixture()
    f.serial.discover.mockImplementationOnce(() => { throw Error('sync serial failure') })
    const serialFailure = await f.service.discover()
    expect(f.service.usbFor(serialFailure).status).toBe('ok')
    f.usb.discover.mockImplementationOnce(() => { throw Error('sync USB failure') })
    const usbFailure = await f.service.discover()
    expect(usbFailure).toBe(result)
    expect(f.service.usbFor(usbFailure).status).toBe('error')
    f.service.dispose()
  })
  it('disposes both providers once and rejects late scans after application shutdown', async () => {
    const f = fixture()
    let finish!: (value: DiscoveryResult) => void
    f.serial.discover.mockImplementationOnce(() => new Promise<DiscoveryResult>(resolve => { finish = resolve }))
    const pending = f.service.discover(); await Promise.resolve()
    f.service.dispose(); f.service.dispose(); finish(result)
    await expect(pending).rejects.toThrow('disposed')
    expect(f.serial.dispose).toHaveBeenCalledOnce()
    expect(f.usb.dispose).toHaveBeenCalledOnce()
    await expect(f.service.discover()).rejects.toThrow('disposed')
  })
})
