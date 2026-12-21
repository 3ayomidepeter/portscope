import type { IpcMain, WebContents } from 'electron'
import type { FirmwareTransferService } from '../services/firmware-transfer'
import { validateChunkSize } from '../services/firmware-transfer'

export function registerFirmwareIpc(ipc: Pick<IpcMain, 'handle' | 'removeHandler'>, contents: WebContents, service: FirmwareTransferService, pickFile: () => Promise<string | undefined>) {
  let disposed = false, picking = false
  const channels: string[] = []
  const valid = () => !disposed && !contents.isDestroyed()
  const handle = (name: string, arity: number, operation: (...args: unknown[]) => unknown) => {
    const channel = `firmware:${name}`; channels.push(channel)
    ipc.handle(channel, (event, ...args: unknown[]) => {
      if (!valid() || event.sender !== contents || !event.senderFrame || event.senderFrame !== contents.mainFrame || args.length !== arity) throw Error('Invalid firmware request')
      if (name !== 'status' && !service.snapshot().enabled) throw Error('Firmware transfer is disabled in production')
      return operation(...args)
    })
  }
  handle('status', 0, () => service.snapshot())
  handle('select', 0, async () => {
    if (picking || service.isActive) throw Error('Firmware operation already active')
    picking = true
    try { const file = await pickFile(); if (!valid()) throw Error('Firmware window closed'); return file ? await service.selectFile(file) : service.snapshot() }
    finally { picking = false }
  })
  handle('start', 1, value => {
    if (picking || !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, 'chunkSize')) throw Error('Invalid firmware transfer options')
    return service.start({ chunkSize: validateChunkSize((value as { chunkSize: unknown }).chunkSize) })
  })
  handle('resume', 0, () => { if (picking) throw Error('Firmware operation already active'); return service.resume() })
  handle('cancel', 0, () => service.cancel())
  const unsubscribe = service.subscribe(snapshot => { if (valid()) contents.send('firmware:state', snapshot) })
  return () => { if (disposed) return; disposed = true; unsubscribe(); for (const channel of channels) ipc.removeHandler(channel) }
}
