import { afterEach, describe, expect, it, vi } from 'vitest'
import { NsisUpdater, type UpdateInfo } from 'electron-updater'
import { ProductionUpdates, type ProductionUpdateOptions } from './production-updates'

const cleanup: (() => void)[] = []
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose() })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function fixture(version = '0.1.1', options: ProductionUpdateOptions = {}) {
  // A real updater supplies the installed semver implementation. No Electron app/network is used.
  const updater = new NsisUpdater(null, {
    version: '0.1.0', name: 'portscope-tests', isPackaged: true,
    appUpdateConfigPath: '/unused/app-update.yml', userDataPath: '/unused/user', baseCachePath: '/unused/cache',
    whenReady: async () => {}, relaunch: () => {}, quit: () => {}, onQuit: () => {},
  })
  updater.logger = null
  const updateInfo: UpdateInfo = { version, releaseDate: '2026-01-01T00:00:00.000Z', releaseNotes: 'notes', path: 'PortScope-0.1.1-win-x64-setup.exe', sha512: Buffer.alloc(64, 1).toString('base64'), files: [{ url: 'PortScope-0.1.1-win-x64-setup.exe', sha512: Buffer.alloc(64, 1).toString('base64'), size: 100 }] }
  const check = vi.spyOn(updater, 'checkForUpdates').mockResolvedValue({ isUpdateAvailable: true, updateInfo, versionInfo: updateInfo })
  const download = vi.spyOn(updater, 'downloadUpdate').mockResolvedValue(['/unused/verified-update.exe'])
  const install = vi.spyOn(updater, 'quitAndInstall').mockImplementation(() => {})
  const save = vi.fn()
  const originalErrors = updater.listenerCount('error')
  const service = new ProductionUpdates(updater, '0.1.0', 'win32', 'x64', save, false, options)
  cleanup.push(() => service.dispose())
  return { updater, service, check, download, install, save, updateInfo, originalErrors }
}

describe('production update checks', () => {
  it('requires an explicitly newer version and disables automatic installation', async () => {
    const { updater, service, download, originalErrors } = fixture()
    expect((await service.check()).state).toBe('available')
    expect(updater).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: false, allowDowngrade: false, allowPrerelease: false, disableWebInstaller: true })
    expect(download).not.toHaveBeenCalled()
    await expect(service.download()).rejects.toThrow('disabled')
    await expect(service.install(true)).rejects.toThrow('disabled')
    service.dispose()
    expect(updater.listenerCount('error')).toBe(originalErrors)
  })

  it('does not offer equal or older versions', async () => {
    for (const version of ['0.1.0', '0.0.9', '0.1.0+new-build']) expect((await fixture(version).service.check()).state).toBe('up-to-date')
  })

  it('handles malformed metadata and network failure', async () => {
    const bad = fixture('invalid')
    expect(await bad.service.check()).toMatchObject({ state: 'error', errorCode: 'metadata', lastCheck: null })
    const failed = fixture()
    failed.check.mockRejectedValueOnce(Error('network'))
    expect((await failed.service.check()).state).toBe('error')
    expect((await failed.service.check()).state).toBe('available')
  })

  it('rejects overlapping checks and labels unsupported formats', async () => {
    const { service } = fixture()
    const pending = service.check()
    await expect(service.check()).rejects.toThrow('progress')
    await pending
    const unsupported = new ProductionUpdates(null, '0.1.0', 'linux', 'x64', () => {}, false)
    expect(await unsupported.check()).toMatchObject({ state: 'unsupported', canCheck: false, canDownload: false })
    await expect(unsupported.download()).rejects.toThrow('disabled')
  })

  it('uses semantic rather than lexical ordering and excludes prereleases', async () => {
    expect((await fixture('0.1.10').service.check()).state).toBe('available')
    expect((await fixture('1.0.0').service.check()).state).toBe('available')
    expect((await fixture('0.2.0-beta.1').service.check()).state).toBe('up-to-date')
    expect((await fixture('0.1.1+build-2').service.check()).state).toBe('available')
  })

  it('rejects missing artifact hashes and malformed release files', async () => {
    for (const files of [[], [{ url: 'update.exe', sha512: 'bad' }], [{ url: 'update.exe', sha512: Buffer.alloc(64).toString('base64'), size: -1 }]]) {
      const { service, updateInfo, check } = fixture()
      check.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { ...updateInfo, files }, versionInfo: updateInfo })
      expect(await service.check()).toMatchObject({ state: 'error', errorCode: 'metadata' })
    }
  })

  it('rejects artifact URLs, traversal, encoded paths, query strings and legacy redirects', async () => {
    for (const url of ['https://evil.example/update.exe', '//evil.example/update.exe', '../update.exe', 'nested/update.exe', 'nested\\update.exe', '%2e%2e%2fupdate.exe', 'update.exe?token=x', 'update.exe#fragment', '.hidden.exe', 'update.exe\n']) {
      const { service, updateInfo, check } = fixture()
      check.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { ...updateInfo, files: [{ ...updateInfo.files[0], url }] }, versionInfo: updateInfo })
      expect(await service.check()).toMatchObject({ state: 'error', errorCode: 'metadata', canDownload: false })
    }
    const { service, updateInfo, check } = fixture()
    check.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { ...updateInfo, path: 'https://evil.example/update.exe' }, versionInfo: updateInfo })
    expect((await service.check()).errorCode).toBe('metadata')
  })

  it('reports real progress after explicit consent and keeps integrity tests non-installable', async () => {
    const { service, updater, download, install } = fixture('0.1.1', { policy: { kind: 'integrity-test' }, installationEnabled: true })
    const result = deferred<string[]>()
    download.mockReturnValueOnce(result.promise)
    await service.check()
    expect(download).not.toHaveBeenCalled()
    const pending = service.download()
    updater.emit('download-progress', { percent: 42, total: 100, transferred: 42, delta: 42, bytesPerSecond: 42 })
    expect(service.status()).toMatchObject({ state: 'downloading', progress: 42, canCancel: true })
    await expect(service.check()).rejects.toThrow('progress')
    await expect(service.download()).rejects.toThrow('progress')
    result.resolve(['/unused/update.exe'])
    expect(await pending).toMatchObject({ state: 'downloaded', progress: 100, canInstall: false })
    expect(updater.listenerCount('download-progress')).toBe(0)
    await expect(service.install(true)).rejects.toThrow('disabled')
    expect(install).not.toHaveBeenCalled()
  })

  it('cancels a download, drains the operation, and requires a new explicit download', async () => {
    const { service, download } = fixture('0.1.1', { policy: { kind: 'integrity-test' } })
    download.mockImplementationOnce(token => token!.createPromise<string[]>(() => {}))
    await service.check()
    const pending = service.download()
    expect(await service.cancelDownload()).toMatchObject({ state: 'available', progress: 0, errorCode: 'cancelled', canDownload: true })
    expect((await pending).state).toBe('available')
    expect(download).toHaveBeenCalledTimes(1)
    expect((await service.download()).state).toBe('downloaded')
    expect(download).toHaveBeenCalledTimes(2)
  })

  it('handles interruptions, integrity failures and signature rejection without automatic retries', async () => {
    const { service, download, install } = fixture('0.1.1', { policy: { kind: 'integrity-test' } })
    for (const [code, expected] of [['ECONNRESET', 'network'], ['ERR_CHECKSUM_MISMATCH', 'integrity'], ['ERR_UPDATER_INVALID_SIGNATURE', 'signature']]) {
      await service.check()
      download.mockRejectedValueOnce(Object.assign(Error('failure'), { code }))
      expect(await service.download()).toMatchObject({ state: 'error', errorCode: expected, canInstall: false })
      await expect(service.download()).rejects.toThrow('No update')
    }
    expect(download).toHaveBeenCalledTimes(3)
    expect(install).not.toHaveBeenCalled()
    await service.check()
    expect((await service.download()).state).toBe('downloaded')
  })

  it('keeps cancellation locked until a slow download settles and discards its late success', async () => {
    const { service, download } = fixture('0.1.1', { policy: { kind: 'integrity-test' } })
    const slow = deferred<string[]>()
    download.mockReturnValueOnce(slow.promise)
    await service.check()
    const downloading = service.download()
    const cancelling = service.cancelDownload()
    expect(service.status()).toMatchObject({ canCheck: false, canDownload: false, canCancel: false })
    await expect(service.download()).rejects.toThrow('progress')
    slow.resolve(['/unused/late.exe'])
    expect(await cancelling).toMatchObject({ state: 'available', canDownload: true, canInstall: false })
    expect((await downloading).state).toBe('available')
  })

  it('reverifies signed downloads and requires confirmation and an idle session at installation', async () => {
    let active = false
    const verifyDownloaded = vi.fn(async () => {})
    const { service, install } = fixture('0.1.1', { policy: { kind: 'signed', verifyDownloaded }, installationEnabled: true, activeSession: () => active })
    await service.check()
    expect((await service.download()).state).toBe('ready')
    await expect(service.install(false)).rejects.toThrow('confirmation')
    active = true
    expect(service.status().canInstall).toBe(false)
    await expect(service.install(true)).rejects.toThrow('active device')
    active = false
    verifyDownloaded.mockImplementationOnce(async () => { active = true })
    await expect(service.install(true)).rejects.toThrow('active device')
    expect(install).not.toHaveBeenCalled()
    active = false
    await service.install(true)
    expect(install).toHaveBeenCalledWith(false, true)
    expect(verifyDownloaded).toHaveBeenCalledTimes(3)
  })

  it('never marks a download ready when the required signature verifier fails', async () => {
    const verifyDownloaded = vi.fn(async () => { throw Error('Invalid publisher') })
    const { service, install } = fixture('0.1.1', { policy: { kind: 'signed', verifyDownloaded }, installationEnabled: true })
    await service.check()
    expect(await service.download()).toMatchObject({ state: 'error', errorCode: 'signature', canInstall: false })
    expect(install).not.toHaveBeenCalled()
  })

  it('invalidates an already downloaded update if signature reverification fails', async () => {
    const verifyDownloaded = vi.fn(async () => {})
    const { service, install } = fixture('0.1.1', { policy: { kind: 'signed', verifyDownloaded }, installationEnabled: true })
    await service.check()
    await service.download()
    verifyDownloaded.mockRejectedValueOnce(Error('File changed'))
    await expect(service.install(true)).rejects.toThrow('signature')
    expect(service.status()).toMatchObject({ state: 'error', errorCode: 'signature', canInstall: false })
    expect(install).not.toHaveBeenCalled()
  })

  it('preserves preferences and last successful check on later network failure', async () => {
    const { service, check, save } = fixture()
    service.setAutomaticChecks(true)
    expect(save).toHaveBeenCalledWith(true)
    const success = await service.check()
    check.mockRejectedValueOnce(Error('offline'))
    expect(await service.check()).toMatchObject({ state: 'error', lastCheck: success.lastCheck, automaticChecks: true })
  })

  it('disposes owned listeners and ignores late checks and progress', async () => {
    const delayed = fixture()
    const check = deferred<Awaited<ReturnType<NsisUpdater['checkForUpdates']>>>()
    delayed.check.mockReturnValueOnce(check.promise)
    const pending = delayed.service.check()
    delayed.service.dispose()
    check.resolve({ isUpdateAvailable: true, updateInfo: delayed.updateInfo, versionInfo: delayed.updateInfo })
    expect((await pending).state).toBe('disabled')
    expect(delayed.updater.listenerCount('error')).toBe(delayed.originalErrors)
    expect(delayed.originalErrors).toBeGreaterThan(0)
    expect(() => delayed.updater.emit('error', Error('late cancelled request'))).not.toThrow()

    const downloading = fixture('0.1.1', { policy: { kind: 'integrity-test' } })
    downloading.download.mockImplementationOnce(token => token!.createPromise<string[]>(() => {}))
    await downloading.service.check()
    const request = downloading.service.download()
    downloading.service.dispose()
    expect((await request).state).toBe('disabled')
    expect(downloading.updater.listenerCount('download-progress')).toBe(0)
    expect(downloading.updater.listenerCount('error')).toBe(downloading.originalErrors)
    await expect(downloading.service.check()).rejects.toThrow('disposed')
  })
})
