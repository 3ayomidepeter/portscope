import type { DiscoveryResult, DiscoverySource } from '../../shared/contracts'
import { createDeviceDiscovery } from './device-discovery'
import { createUsbDiscovery, type SerialUsbEvidence } from './usb-discovery'
import type { DeviceIdentity } from './device-identity'
import type { UsbDiscoveryOutcome } from './usb-types'

interface SerialDiscovery {
  discover(): Promise<DiscoveryResult>
  identitiesFor(result: DiscoveryResult): ReadonlyMap<string, DeviceIdentity>
  dispose(): void
}
interface UsbDiscovery { discover(serial: Promise<readonly SerialUsbEvidence[]>): Promise<UsbDiscoveryOutcome>; dispose(): void }

/** One monitor scan, independently failing serial and USB inventories. */
export function createHardwareDiscovery(options: { platform?: NodeJS.Platform; serial?: SerialDiscovery; usb?: UsbDiscovery } = {}) {
  const platform = options.platform ?? process.platform
  const serial = options.serial ?? createDeviceDiscovery({ platform }), usb = options.usb ?? createUsbDiscovery({ platform })
  const evidence = new WeakMap<DiscoveryResult, { identities: ReadonlyMap<string, DeviceIdentity>; usb: UsbDiscoveryOutcome }>()
  let pending: Promise<DiscoveryResult> | undefined, disposed = false
  function discover(): Promise<DiscoveryResult> {
    if (disposed) return Promise.reject(Error('Hardware discovery disposed'))
    if (pending) return pending
    const serialRequest = Promise.resolve().then(() => serial.discover())
    const links = serialRequest.then(result => [...serial.identitiesFor(result)].flatMap(([path, value]) => value.origin === 'cim' ? [{ path, instanceId: value.instanceId }] : [])).catch(() => [])
    pending = Promise.allSettled([serialRequest, Promise.resolve().then(() => usb.discover(links))]).then(([ports, devices]) => {
      if (disposed) throw Error('Hardware discovery disposed')
      const sources: DiscoverySource[] = platform === 'win32' ? ['serialport', 'win32-serialport', 'win32-potsmodem'] : ['serialport']
      const result: DiscoveryResult = ports.status === 'fulfilled' ? ports.value : {
        ports: [], providers: sources.map(source => ({ source, status: 'error', message: 'Serial provider unavailable. Refresh to retry.' })), partial: true, completedAt: '',
      }
      evidence.set(result, { identities: ports.status === 'fulfilled' ? serial.identitiesFor(result) : new Map(),
        usb: devices.status === 'fulfilled' ? devices.value : { status: 'error', observations: [], message: 'USB inventory unavailable. Refresh to retry.' },
      })
      return result
    }).finally(() => { pending = undefined })
    return pending
  }
  return { discover, identitiesFor(result: DiscoveryResult) { return evidence.get(result)?.identities ?? new Map<string, DeviceIdentity>() },
    usbFor(result: DiscoveryResult): UsbDiscoveryOutcome { return evidence.get(result)?.usb ?? { status: 'error', observations: [], message: 'USB inventory unavailable.' } },
    dispose() { if (disposed) return; disposed = true; serial.dispose(); usb.dispose() },
  }
}
