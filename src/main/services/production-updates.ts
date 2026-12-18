import { CancellationToken, type AppUpdater, type ProgressInfo, type UpdateInfo } from 'electron-updater'
import type { UpdateErrorCode, UpdateSnapshot } from '../../shared/contracts/updates'

/** Main-process deployment policy. It is never accepted from IPC or environment input. */
export type UpdatePolicy =
  | { kind: 'disabled' }
  | { kind: 'integrity-test' }
  | { kind: 'signed'; verifyDownloaded: (files: readonly string[]) => Promise<void> }

export interface ProductionUpdateOptions {
  policy?: UpdatePolicy
  installationEnabled?: boolean
  activeSession?: () => boolean
}

function notesText(notes: UpdateInfo['releaseNotes']): string {
  if (typeof notes === 'string') return notes.slice(0, 10000)
  if (!Array.isArray(notes)) return ''
  return notes.slice(0, 20).map(note => note && typeof note.note === 'string' ? note.note : '').join('\n\n').slice(0, 10000)
}

function validateMetadata(info: UpdateInfo): void {
  if (!info || typeof info.version !== 'string' || info.version.length > 100 || !Array.isArray(info.files) || !info.files.length || info.files.length > 20) throw Object.assign(Error('Invalid update metadata'), { code: 'ERR_UPDATER_INVALID_UPDATE_INFO' })
  // Our builder emits basenames. Reject metadata that could redirect an artifact request
  // to another origin/path, including percent-encoded paths or legacy path overrides.
  const artifactName = (name: unknown): boolean => typeof name === 'string' && name.length <= 255 && /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:exe|zip|dmg|AppImage|deb)$/.test(name) && !name.includes('..')
  if (info.path !== undefined && !artifactName(info.path)) throw Object.assign(Error('Invalid legacy artifact path'), { code: 'ERR_UPDATER_INVALID_UPDATE_INFO' })
  for (const file of info.files) {
    if (!file || !artifactName(file.url) || typeof file.sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512) || (file.size !== undefined && (!Number.isSafeInteger(file.size) || file.size <= 0))) throw Object.assign(Error('Invalid update artifact metadata'), { code: 'ERR_UPDATER_INVALID_UPDATE_INFO' })
  }
}

function failure(error: unknown): { errorCode: UpdateErrorCode; message: string } {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  if (/SIGNATURE|PUBLISHER/.test(code)) return { errorCode: 'signature', message: 'Publisher signature verification failed. The update will not be installed.' }
  if (/CHECKSUM|SHA512|INVALID_UPDATE_FILE/.test(code)) return { errorCode: 'integrity', message: 'The downloaded update failed integrity verification. Check again before retrying.' }
  if (/UPDATE_INFO|INVALID_VERSION|NO_CHECKSUM|LATEST_VERSION_NOT_FOUND|CHANNEL_FILE_NOT_FOUND/.test(code)) return { errorCode: 'metadata', message: 'Release metadata is missing or invalid. Retry after the release feed is corrected.' }
  return { errorCode: 'network', message: 'The update request failed or was interrupted. Check your connection and check for updates again.' }
}

/** Owns requests and listeners; electron-updater owns platform downloads and verification. */
export class ProductionUpdates {
  private busy = false
  private disposed = false
  private generation = 0
  private token: CancellationToken | null = null
  private downloadTask: Promise<UpdateSnapshot> | null = null
  private progressListener: ((info: ProgressInfo) => void) | null = null
  private downloadedFiles: string[] = []
  private operationError: Error | null = null
  private readonly policy: UpdatePolicy
  private readonly activeSession: () => boolean
  private snapshot: UpdateSnapshot
  private readonly onError = (error: Error) => {
    this.operationError = error
    // Promise failures are handled by their operation. This also catches late platform install errors.
    if (!this.disposed && !this.busy) {
      this.downloadedFiles = []
      Object.assign(this.snapshot, { state: 'error', ...failure(error) })
    }
  }

  constructor(private readonly updater: AppUpdater | null, version: string, platform: string, arch: string, private readonly save: (value: boolean) => void, automaticChecks: boolean, private readonly options: ProductionUpdateOptions = {}) {
    this.policy = options.policy ?? { kind: 'disabled' }
    this.activeSession = options.activeSession ?? (() => false)
    this.snapshot = {
      state: updater ? 'idle' : 'unsupported', version, availableVersion: null, platform, arch, simulated: false,
      lastCheck: null, progress: 0, releaseNotes: '', automaticChecks, errorCode: null,
      message: updater ? this.policy.kind === 'integrity-test' ? 'Isolated update integration test. Real downloads; installation is disabled.' : 'Checks use the official PortScope release feed. Unsigned previews cannot install updates.' : 'This distribution requires a manual update; see the official release instructions.',
      canCheck: false, canDownload: false, canCancel: false, canInstall: false,
    }
    if (updater) {
      updater.autoDownload = false
      updater.autoInstallOnAppQuit = false
      updater.allowPrerelease = false
      updater.allowDowngrade = false
      updater.disableWebInstaller = true
      updater.on('error', this.onError)
    }
  }

  status(): UpdateSnapshot {
    return {
      ...this.snapshot,
      canCheck: !!this.updater && !this.disposed && !this.busy,
      canDownload: !this.disposed && !this.busy && this.policy.kind !== 'disabled' && this.snapshot.state === 'available',
      canCancel: !this.disposed && !!this.token && !this.token.cancelled && this.snapshot.state === 'downloading',
      canInstall: !this.disposed && !this.busy && this.policy.kind === 'signed' && this.options.installationEnabled === true && this.snapshot.state === 'ready' && !this.activeSession(),
    }
  }

  setAutomaticChecks(value: boolean): UpdateSnapshot {
    this.assertAlive()
    this.save(value)
    this.snapshot.automaticChecks = value
    return this.status()
  }

  private assertAlive(): void { if (this.disposed) throw Error('Update service is disposed') }
  private begin(): number {
    this.assertAlive()
    if (this.busy) throw Error('Another update operation is in progress')
    this.busy = true
    this.operationError = null
    return ++this.generation
  }
  private current(operation: number): boolean { return !this.disposed && operation === this.generation }

  async check(): Promise<UpdateSnapshot> {
    const operation = this.begin()
    if (!this.updater) { this.busy = false; return this.status() }
    this.downloadedFiles = []
    Object.assign(this.snapshot, { state: 'checking', availableVersion: null, progress: 0, releaseNotes: '', errorCode: null, message: 'Checking for application updates…' })
    try {
      const result = await this.updater.checkForUpdates()
      if (!this.current(operation)) return this.status()
      if (!result) throw Object.assign(Error('No metadata returned'), { code: 'ERR_UPDATER_INVALID_UPDATE_INFO' })
      validateMetadata(result.updateInfo)
      let comparison: number
      try { comparison = this.updater.currentVersion.compare(result.updateInfo.version) } catch { throw Object.assign(Error('Invalid version'), { code: 'ERR_UPDATER_INVALID_VERSION' }) }
      const stableVersion = !result.updateInfo.version.split('+')[0].includes('-')
      const available = result.isUpdateAvailable && comparison < 0 && stableVersion
      Object.assign(this.snapshot, {
        lastCheck: new Date().toISOString(), state: available ? 'available' : 'up-to-date',
        availableVersion: available ? result.updateInfo.version : null,
        releaseNotes: available ? notesText(result.updateInfo.releaseNotes) : '',
        message: available ? `Version ${result.updateInfo.version} is available.${this.policy.kind === 'disabled' ? ' Downloads are disabled until trusted signed releases are configured.' : ' Download requires your consent.'}` : 'No newer stable update available. Equal versions and downgrades are not offered.',
      })
    } catch (error) {
      if (this.current(operation)) Object.assign(this.snapshot, { state: 'error', ...failure(error) })
    } finally { if (this.current(operation)) this.busy = false }
    return this.status()
  }

  download(): Promise<UpdateSnapshot> {
    try {
      this.assertAlive()
      if (this.busy) throw Error('Another update operation is in progress')
      if (this.policy.kind === 'disabled') throw Error('Downloads are disabled until trusted signed releases are configured')
      if (!this.updater || this.snapshot.state !== 'available' || !this.snapshot.availableVersion) throw Error('No update available for download')
      const operation = this.begin()
      const token = new CancellationToken()
      this.token = token
      this.downloadedFiles = []
      Object.assign(this.snapshot, { state: 'downloading', progress: 0, errorCode: null, message: 'Downloading update…' })
      this.progressListener = info => {
        if (this.current(operation) && !token.cancelled && Number.isFinite(info.percent)) this.snapshot.progress = Math.max(0, Math.min(100, info.percent))
      }
      this.updater.on('download-progress', this.progressListener)
      this.downloadTask = this.performDownload(operation, token)
      return this.downloadTask
    } catch (error) { return Promise.reject(error) }
  }

  private async performDownload(operation: number, token: CancellationToken): Promise<UpdateSnapshot> {
    try {
      const files = await this.updater!.downloadUpdate(token)
      if (!this.current(operation)) return this.status()
      if (!files.length || files.some(file => typeof file !== 'string' || !file)) throw Object.assign(Error('No downloaded artifact'), { code: 'ERR_UPDATER_INVALID_UPDATE_FILE' })
      if (this.policy.kind === 'signed') await this.verifyDownloaded(files)
      if (!this.current(operation)) return this.status()
      if (token.cancelled) this.cancelled()
      else {
        this.downloadedFiles = [...files]
        Object.assign(this.snapshot, {
          state: this.policy.kind === 'signed' && this.options.installationEnabled === true ? 'ready' : 'downloaded', progress: 100,
          message: this.policy.kind === 'integrity-test' ? 'Test artifact downloaded and integrity checked. Installation is permanently disabled in this test mode.' : this.options.installationEnabled ? 'Verified update ready. Disconnect any device session before restarting.' : 'Download verified. Installation is disabled pending production release approval.',
        })
      }
    } catch (error) {
      if (this.current(operation)) {
        if (token.cancelled) this.cancelled()
        else Object.assign(this.snapshot, { state: 'error', ...failure(error) })
      }
    } finally {
      if (this.progressListener) this.updater?.removeListener('download-progress', this.progressListener)
      this.progressListener = null
      token.dispose()
      if (this.current(operation)) { this.token = null; this.downloadTask = null; this.busy = false }
    }
    return this.status()
  }

  private cancelled(): UpdateSnapshot {
    Object.assign(this.snapshot, { state: 'available', progress: 0, errorCode: 'cancelled', message: 'Download cancelled. No update will be installed; another download requires your consent.' })
    return this.status()
  }

  async cancelDownload(): Promise<UpdateSnapshot> {
    this.assertAlive()
    if (!this.token || this.snapshot.state !== 'downloading') throw Error('No download in progress')
    this.snapshot.message = 'Cancelling download…'
    this.token.cancel()
    // Keep the operation lock until upstream networking and cache cleanup have finished.
    await this.downloadTask
    return this.status()
  }

  async install(confirm: boolean): Promise<UpdateSnapshot> {
    this.assertAlive()
    if (!confirm) throw Error('Explicit confirmation required')
    if (this.policy.kind !== 'signed' || this.options.installationEnabled !== true) throw Error('Installation is disabled until trusted signed releases are configured')
    if (this.activeSession()) throw Error('Disconnect the active device session first')
    if (this.snapshot.state !== 'ready' || !this.downloadedFiles.length || !this.updater) throw Error('No verified update ready to install')
    const operation = this.begin()
    try {
      await this.verifyDownloaded(this.downloadedFiles)
      if (!this.current(operation)) return this.status()
      if (this.activeSession()) throw Object.assign(Error('Disconnect the active device session first'), { code: 'ERR_UPDATE_ACTIVE_SESSION' })
      this.snapshot.message = 'Restarting to install the verified update…'
      this.updater.quitAndInstall(false, true)
      if (this.operationError) throw this.operationError
    } catch (error) {
      const activeSessionError = error && typeof error === 'object' && 'code' in error && error.code === 'ERR_UPDATE_ACTIVE_SESSION'
      if (this.current(operation) && !activeSessionError) {
        this.downloadedFiles = []
        Object.assign(this.snapshot, { state: 'error', ...failure(error) })
      }
      throw error
    } finally { if (this.current(operation)) this.busy = false }
    return this.status()
  }

  private async verifyDownloaded(files: readonly string[]): Promise<void> {
    if (this.policy.kind !== 'signed') throw Error('Signed release policy required')
    try { await this.policy.verifyDownloaded(files) }
    catch { throw Object.assign(Error('Publisher signature verification failed'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' }) }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    ++this.generation
    this.token?.cancel()
    this.token?.dispose()
    this.token = null
    this.downloadedFiles = []
    this.updater?.removeListener('error', this.onError)
    // AppUpdater owns a permanent error logger; keep it attached for any upstream
    // error emitted after a cancelled request. Never removeAllListeners() here.
    if (this.progressListener) this.updater?.removeListener('download-progress', this.progressListener)
    this.progressListener = null
    Object.assign(this.snapshot, { state: 'disabled', message: 'Update service stopped.' })
  }
}
