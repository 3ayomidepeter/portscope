import type { PortInfo } from '../../shared/contracts'
type RawPort = Partial<Record<keyof PortInfo, unknown>> & { serialNumber?: unknown }
export function createDiscovery(list: () => Promise<RawPort[]> = async () => (await import('serialport')).SerialPort.list(), observe?: (raw: readonly RawPort[], normalized: PortInfo[]) => void) {
  let pending: Promise<PortInfo[]> | undefined
  return (): Promise<PortInfo[]> => {
    if (pending) return pending
    pending = Promise.resolve().then(list).then(ports => {
      if (!Array.isArray(ports)) throw new Error('Invalid port list')
      const seen = new Set<string>()
      const normalized = ports.flatMap(port => {
        if (!port || typeof port.path !== 'string' || !port.path.trim() || seen.has(port.path)) return []
        seen.add(port.path)
        const result: PortInfo = { path: port.path }
        for (const key of ['manufacturer', 'vendorId', 'productId', 'friendlyName'] as const) if (typeof port[key] === 'string' && port[key]) result[key] = port[key]
        return [result]
      })
      observe?.(ports, normalized)
      return normalized
    }).finally(() => { pending = undefined })
    return pending
  }
}
