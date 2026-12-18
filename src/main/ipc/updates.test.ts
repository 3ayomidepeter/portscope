import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { IpcMain, WebContents } from 'electron'
import type { AppUpdater } from 'electron-updater'
import { registerUpdateIpc } from './updates'
import { ProductionUpdates } from '../services/production-updates'
import { createUpdateController, officialReleaseFeed, updateMode, type UpdateEnvironment } from '../services/update-provider-factory'

function fixture() {
  const updater = Object.assign(new EventEmitter(), {
    currentVersion: { compare: () => -1 },
    checkForUpdates: vi.fn(async () => ({ isUpdateAvailable: true, updateInfo: { version: '0.1.1', files: [{ url: 'PortScope-0.1.1-win-x64-setup.exe', sha512: Buffer.alloc(64).toString('base64'), size: 123 }] } })),
    downloadUpdate: vi.fn(), quitAndInstall: vi.fn(),
  })
  const save = vi.fn()
  const service = new ProductionUpdates(updater as unknown as AppUpdater, '0.1.0', 'win32', 'x64', save, false)
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const ipc = { handle: (channel: string, callback: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, callback), removeHandler: (channel: string) => handlers.delete(channel) } as unknown as IpcMain
  const contents = { mainFrame: {}, isDestroyed: () => false } as unknown as WebContents
  const confirm = vi.fn(async () => true)
  const dispose = registerUpdateIpc(ipc, contents, service, true, confirm)
  const event = { sender: contents, senderFrame: contents.mainFrame }
  return { service, updater, save, handlers, dispose, confirm, event, call: (name: string, ...args: unknown[]) => handlers.get(`updates:${name}`)!(event, ...args) }
}

describe('production update IPC integration', () => {
  it('routes typed operations to the real production service and preserves its signing gate', async () => {
    const f = fixture()
    expect(await f.call('check', undefined)).toMatchObject({ state: 'available', simulated: false, availableVersion: '0.1.1', canDownload: false })
    await expect(f.call('download')).rejects.toThrow('disabled')
    await expect(f.call('install', true)).rejects.toThrow('disabled')
    expect(f.confirm).not.toHaveBeenCalled()
    expect(f.updater.downloadUpdate).not.toHaveBeenCalled()
    expect(f.call('preference', true)).toMatchObject({ automaticChecks: true })
    expect(f.save).toHaveBeenCalledWith(true)
    f.dispose(); f.service.dispose()
    expect(f.handlers.size).toBe(0)
    expect(f.updater.listenerCount('error')).toBe(0)
  })
  it('rejects child frames, unrelated windows, unexpected arguments and renderer feed selection', async () => {
    const f = fixture(), status = f.handlers.get('updates:status')!
    expect(() => status({ ...f.event, senderFrame: {} })).toThrow('Invalid update request')
    expect(() => status({ ...f.event, sender: {} })).toThrow('Invalid update request')
    for (const args of [[], ['available'], [{ url: 'http://localhost:1234' }], [undefined, 'extra']]) expect(() => f.call('check', ...args)).toThrow('Invalid update request')
    expect(() => f.call('status', true)).toThrow('Invalid update request')
    expect(() => f.call('download', { consent: true })).toThrow('Invalid update request')
    expect(() => f.call('cancel', true)).toThrow('Invalid update request')
    expect(() => f.call('preference', 'true')).toThrow('Invalid update request')
    await expect(f.call('install', 'true')).rejects.toThrow('Invalid update request')
    expect(f.updater.checkForUpdates).not.toHaveBeenCalled()
    f.dispose(); f.service.dispose()
  })

  it('allows only one native confirmation and blocks concurrent update mutations', async () => {
    const f = fixture()
    const ready = { ...f.service.status(), state: 'ready' as const, canInstall: true }
    vi.spyOn(f.service, 'status').mockReturnValue(ready)
    const install = vi.spyOn(f.service, 'install').mockResolvedValue(ready)
    let answer!: (accepted: boolean) => void
    f.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { answer = resolve }))
    const pending = f.call('install', true)
    await expect(f.call('install', true)).rejects.toThrow('progress')
    expect(() => f.call('check', undefined)).toThrow('progress')
    expect(() => f.call('download')).toThrow('progress')
    expect(f.call('status')).toEqual(ready)
    expect(f.confirm).toHaveBeenCalledTimes(1)
    answer(true)
    await pending
    expect(install).toHaveBeenCalledExactlyOnceWith(true)
    f.dispose(); f.service.dispose()
  })

  it('releases the confirmation lock after cancellation or dialog failure', async () => {
    const f = fixture()
    const ready = { ...f.service.status(), state: 'ready' as const, canInstall: true }
    vi.spyOn(f.service, 'status').mockReturnValue(ready)
    const install = vi.spyOn(f.service, 'install').mockResolvedValue(ready)
    f.confirm.mockResolvedValueOnce(false)
    await f.call('install', true)
    expect(install).not.toHaveBeenCalled()
    f.confirm.mockRejectedValueOnce(Error('Dialog unavailable'))
    await expect(f.call('install', true)).rejects.toThrow('Dialog unavailable')
    await f.call('install', true)
    expect(install).toHaveBeenCalledExactlyOnceWith(true)
    f.dispose(); f.service.dispose()
  })

  it('invalidates a pending confirmation when its IPC handlers are removed', async () => {
    const f = fixture()
    const ready = { ...f.service.status(), state: 'ready' as const, canInstall: true }
    vi.spyOn(f.service, 'status').mockReturnValue(ready)
    const install = vi.spyOn(f.service, 'install').mockResolvedValue(ready)
    let answer!: (accepted: boolean) => void
    f.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { answer = resolve }))
    const pending = f.call('install', true)
    f.dispose()
    answer(true)
    await expect(pending).rejects.toThrow('no longer valid')
    expect(install).not.toHaveBeenCalled()
    expect(f.handlers.size).toBe(0)
    f.service.dispose()
  })
})

describe('production provider selection', () => {
  const environment: UpdateEnvironment = { packaged: true, version: '0.1.0', platform: 'win32', arch: 'x64', distribution: 'nsis', portable: false, appImage: false }
  it('selects supported formats without accepting environment feed overrides', () => {
    expect(updateMode(environment)).toBe('nsis')
    expect(updateMode({ ...environment, portable: true })).toBe('manual')
    expect(updateMode({ ...environment, distribution: 'unpacked' })).toBe('manual')
    expect(updateMode({ ...environment, platform: 'darwin', arch: 'arm64', distribution: 'mac' })).toBe('mac')
    expect(updateMode({ ...environment, platform: 'linux', distribution: 'deb' })).toBe('manual')
    expect(updateMode({ ...environment, platform: 'linux', distribution: 'deb', appImage: true })).toBe('appimage')
    expect(updateMode({ ...environment, distribution: 'unknown' })).toBe('manual')
    expect(officialReleaseFeed).toEqual({ provider: 'github', owner: '3ayomidepeter', repo: 'portscope', private: false })
    expect(Object.isFrozen(officialReleaseFeed)).toBe(true)
  })
  it('never constructs the mock provider for a packaged unsupported distribution', async () => {
    const service = createUpdateController({ ...environment, distribution: 'portable' }, () => false, () => {}, false)
    expect(service).toBeInstanceOf(ProductionUpdates)
    expect(await service.check()).toMatchObject({ simulated: false, state: 'unsupported', canInstall: false })
    service.dispose()
    const development = createUpdateController({ ...environment, packaged: false }, () => false, () => {}, false)
    expect(development.status().simulated).toBe(true)
    development.dispose()
  })
})
