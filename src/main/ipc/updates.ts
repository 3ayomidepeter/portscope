import type { IpcMain, WebContents } from 'electron'
import type { UpdateScenario, UpdateSnapshot } from '../../shared/contracts/updates'

export interface UpdateController {
  status(): UpdateSnapshot
  check(scenario?: UpdateScenario): Promise<UpdateSnapshot>
  download(): Promise<UpdateSnapshot>
  cancelDownload(): Promise<UpdateSnapshot>
  install(confirm: boolean): Promise<UpdateSnapshot>
  setAutomaticChecks(enabled: boolean): UpdateSnapshot
  dispose(): void
}

/** Only the owning window's main frame can use these fixed operations. */
export function registerUpdateIpc(ipc: Pick<IpcMain, 'handle' | 'removeHandler'>, contents: WebContents, updates: UpdateController, packaged: boolean, confirmInstall: () => Promise<boolean>) {
  const channels: string[] = []
  let installPending = false
  let disposed = false
  function requireNoConfirmation() { if (installPending) throw Error('Another update operation is in progress') }
  function handle(name: string, arity: number, operation: (...args: unknown[]) => unknown) {
    const channel = `updates:${name}`
    channels.push(channel)
    ipc.handle(channel, (event, ...args: unknown[]) => {
      if (disposed || contents.isDestroyed() || event.sender !== contents || event.senderFrame !== contents.mainFrame || args.length !== arity) throw Error('Invalid update request')
      return operation(...args)
    })
  }
  handle('status', 0, () => updates.status())
  handle('check', 1, scenario => {
    if ((packaged && scenario !== undefined) || (scenario !== undefined && !['none', 'available', 'network-error', 'interrupted', 'verification-error'].includes(scenario as string))) throw Error('Invalid update request')
    requireNoConfirmation()
    return updates.check(scenario as UpdateScenario | undefined)
  })
  handle('download', 0, () => { requireNoConfirmation(); return updates.download() })
  handle('cancel', 0, () => { requireNoConfirmation(); return updates.cancelDownload() })
  handle('install', 1, async confirm => {
    if (typeof confirm !== 'boolean') throw Error('Invalid update request')
    requireNoConfirmation()
    if (!confirm) return updates.install(false)
    if (!updates.status().canInstall) throw Error('Installation is disabled or no verified update is ready')
    installPending = true
    try {
      const accepted = await confirmInstall()
      if (disposed || contents.isDestroyed()) throw Error('Update confirmation is no longer valid')
      if (!accepted) return updates.status()
      // The service rechecks verification and device activity after the dialog.
      return await updates.install(true)
    } finally { installPending = false }
  })
  handle('preference', 1, value => {
    if (typeof value !== 'boolean') throw Error('Invalid update request')
    return updates.setAutomaticChecks(value)
  })
  return () => { disposed = true; for (const channel of channels) ipc.removeHandler(channel) }
}
