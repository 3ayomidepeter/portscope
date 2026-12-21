import type { DeviceSnapshot, DiscoveryResult } from '../../shared/contracts'

interface DiscoveryIpc {
  handle(channel: string, listener: (event: { senderFrame: unknown }, ...args: unknown[]) => unknown): void
  removeHandler(channel: string): void
}
/** Both entry points use the same snapshot and accept no commands or arguments. */
export function registerDiscoveryIpc(ipc: DiscoveryIpc, contents: { mainFrame: unknown; isDestroyed?(): boolean; send?(channel: string, snapshot: DeviceSnapshot): void }, discover: () => Promise<DiscoveryResult>, monitoring?: { snapshot(): DeviceSnapshot; subscribe(listener: (snapshot: DeviceSnapshot) => void): () => void }) {
  const validate = (event: { senderFrame: unknown }, args: unknown[]) => {
    if (!event.senderFrame || event.senderFrame !== contents.mainFrame || args.length) throw Error('Invalid request')
  }
  ipc.handle('ports:discover', async (event, ...args) => { validate(event, args); return discover() })
  ipc.handle('ports:list', async (event, ...args) => { validate(event, args); return (await discover()).ports })
  let unsubscribe: (() => void) | undefined
  if (monitoring) {
    ipc.handle('ports:snapshot', (event, ...args) => { validate(event, args); return monitoring.snapshot() })
    unsubscribe = monitoring.subscribe(snapshot => { if (!contents.isDestroyed?.()) contents.send?.('ports:changed', snapshot) })
  }
  return () => { unsubscribe?.(); ipc.removeHandler('ports:discover'); ipc.removeHandler('ports:list'); if (monitoring) ipc.removeHandler('ports:snapshot') }
}
