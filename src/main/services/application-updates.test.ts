import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { AppUpdater } from 'electron-updater'
import { ApplicationUpdates } from './application-updates'
import { ProductionUpdates, type ProductionUpdateOptions } from './production-updates'

function deferred<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

function fixture(options: ProductionUpdateOptions = {}) {
  const result = { isUpdateAvailable: true, updateInfo: { version: '0.1.1', files: [{ url: 'PortScope-0.1.1-mac-arm64.zip', sha512: Buffer.alloc(64).toString('base64'), size: 100 }] } }
  const updater = Object.assign(new EventEmitter(), {
    currentVersion: { compare: () => -1 },
    checkForUpdates: vi.fn(async () => result),
    downloadUpdate: vi.fn(async () => ['/unused/update.zip']),
    quitAndInstall: vi.fn(),
  })
  const create = vi.fn((activeSession: () => boolean) => new ProductionUpdates(updater as unknown as AppUpdater, '0.1.0', 'darwin', 'arm64', () => {}, false, { ...options, activeSession }))
  const app = new ApplicationUpdates(create)
  return { app, create, updater, result }
}

describe('application-lifetime macOS update controller', () => {
  it('constructs one underlying controller across window reopen and removes owned listeners on application quit', () => {
    const { app, create, updater } = fixture()
    for (let index = 0; index < 4; index++) {
      const window = app.attach(() => false)
      expect(window.status().state).toBe('idle')
      expect(updater.listenerCount('error')).toBe(1)
      window.dispose()
      window.dispose()
      expect(window.status().state).toBe('disabled')
    }
    expect(create).toHaveBeenCalledTimes(1)
    app.dispose()
    app.dispose()
    expect(updater.listenerCount('error')).toBe(0)
    expect(() => app.attach(() => false)).toThrow('disposed')
  })

  it('retains the operation lock across reopen and never delivers an active result to a disposed window', async () => {
    const { app, updater, result } = fixture()
    const pending = deferred<typeof result>()
    updater.checkForUpdates.mockReturnValueOnce(pending.promise)
    const oldWindow = app.attach(() => false)
    const oldCheck = oldWindow.check()
    oldWindow.dispose()
    const newWindow = app.attach(() => false)
    expect(newWindow.status().state).toBe('checking')
    await expect(newWindow.check()).rejects.toThrow('progress')
    pending.resolve(result)
    expect((await oldCheck).state).toBe('disabled')
    expect(newWindow.status().state).toBe('available')
    await newWindow.check()
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(2)
    app.dispose()
  })

  it('cancels a last-window download and keeps a reopened window locked until cancellation drains', async () => {
    const { app, updater } = fixture({ policy: { kind: 'integrity-test' } })
    const pending = deferred<string[]>()
    updater.downloadUpdate.mockReturnValueOnce(pending.promise)
    const oldWindow = app.attach(() => false)
    await oldWindow.check()
    const download = oldWindow.download()
    oldWindow.dispose()
    const newWindow = app.attach(() => false)
    expect(newWindow.status()).toMatchObject({ state: 'downloading', canCheck: false, canCancel: false })
    await expect(newWindow.download()).rejects.toThrow('progress')
    pending.resolve(['/unused/update.zip'])
    expect((await download).state).toBe('disabled')
    expect(newWindow.status()).toMatchObject({ state: 'available', errorCode: 'cancelled', canInstall: false })
    expect(updater.listenerCount('download-progress')).toBe(0)
    app.dispose()
  })

  it('retains a closing device session until disconnect completes and checks newly attached sessions', async () => {
    const { app, updater } = fixture({ policy: { kind: 'signed', verifyDownloaded: async () => {} }, installationEnabled: true })
    let oldSessionActive = true
    const oldWindow = app.attach(() => oldSessionActive)
    await oldWindow.check()
    await oldWindow.download()
    oldWindow.dispose()
    let newSessionActive = false
    const newWindow = app.attach(() => newSessionActive)
    expect(newWindow.status().canInstall).toBe(false)
    await expect(newWindow.install(true)).rejects.toThrow('active device')
    oldSessionActive = false
    expect(newWindow.status().canInstall).toBe(true)
    newSessionActive = true
    await expect(newWindow.install(true)).rejects.toThrow('active device')
    newSessionActive = false
    await newWindow.install(true)
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(1)
    app.dispose()
  })

  it('ignores an operation completing after application shutdown', async () => {
    const { app, updater, result } = fixture()
    const pending = deferred<typeof result>()
    updater.checkForUpdates.mockReturnValueOnce(pending.promise)
    const window = app.attach(() => false)
    const check = window.check()
    app.dispose()
    pending.resolve(result)
    expect((await check).state).toBe('disabled')
    expect(updater.listenerCount('error')).toBe(0)
    await expect(window.check()).rejects.toThrow('disposed')
  })
})
