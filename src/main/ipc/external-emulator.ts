import type { IpcMain, WebContents } from 'electron'
import type { ExternalEmulatorService } from '../services/external-emulator'
import { validateEmulatorCommand, validateEmulatorConfig } from '../services/external-emulator'

export function registerExternalEmulatorIpc(ipc: Pick<IpcMain, 'handle' | 'removeHandler'>, contents: WebContents, service: ExternalEmulatorService) {
  let disposed = false
  const channels: string[] = []
  const handle = (name: string, arity: number, operation: (...args: unknown[]) => unknown) => {
    const channel = `emulator:${name}`
    channels.push(channel)
    ipc.handle(channel, (event, ...args: unknown[]) => {
      if (disposed || contents.isDestroyed() || event.sender !== contents || !event.senderFrame || event.senderFrame !== contents.mainFrame || args.length !== arity) throw Error('Invalid emulator request')
      return operation(...args)
    })
  }
  handle('connect', 1, value => service.connect(validateEmulatorConfig(value)))
  handle('disconnect', 0, () => service.disconnect())
  handle('command', 1, value => service.command(validateEmulatorCommand(value)))
  handle('status', 0, () => service.snapshot())
  const unsubscribe = service.subscribe(snapshot => { if (!disposed && !contents.isDestroyed()) contents.send('emulator:state', snapshot) })
  return () => { if (disposed) return; disposed = true; unsubscribe(); for (const channel of channels) ipc.removeHandler(channel) }
}
