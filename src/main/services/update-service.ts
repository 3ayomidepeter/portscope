import type { UpdateScenario, UpdateSnapshot } from '../../shared/contracts/updates'

/** Development provider: never downloads, executes or installs a file. */
export class UpdateService {
  private busy = false
  private disposed = false
  private cancelled = false
  private pendingDelay: { timer: ReturnType<typeof setTimeout>; reject: (error: Error) => void } | null = null
  private downloadTask: Promise<UpdateSnapshot> | null = null
  private scenario: UpdateScenario = 'none'
  private snapshot: UpdateSnapshot

  constructor(version: string, platform: string, arch: string, simulated: boolean, private readonly active: () => boolean, private readonly save: (enabled: boolean) => void, automaticChecks = false) {
    this.snapshot = {
      state: simulated ? 'idle' : 'disabled', version, availableVersion: null, platform, arch, simulated,
      lastCheck: null, progress: 0, releaseNotes: '', automaticChecks, errorCode: null,
      message: simulated ? 'Development update simulator' : 'Automatic updates disabled: trusted signed releases are not configured.',
      canCheck: false, canDownload: false, canCancel: false, canInstall: false,
    }
  }

  status(): UpdateSnapshot {
    return {
      ...this.snapshot,
      canCheck: this.snapshot.simulated && !this.busy && !this.disposed,
      canDownload: this.snapshot.simulated && !this.busy && !this.disposed && this.snapshot.state === 'available',
      canCancel: !this.disposed && !this.cancelled && this.snapshot.state === 'downloading',
      canInstall: !this.disposed && !this.busy && this.snapshot.simulated && this.snapshot.state === 'ready' && !this.active(),
    }
  }

  setAutomaticChecks(enabled: boolean): UpdateSnapshot {
    this.assertAlive()
    this.save(enabled)
    this.snapshot.automaticChecks = enabled
    return this.status()
  }

  private assertAlive(): void { if (this.disposed) throw Error('Update service is disposed') }
  private delay(): Promise<void> {
    if (this.cancelled || this.disposed) return Promise.reject(Error('cancelled'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pendingDelay = null; resolve() }, 50)
      this.pendingDelay = { timer, reject }
    })
  }
  private stopDelay(): void {
    if (!this.pendingDelay) return
    clearTimeout(this.pendingDelay.timer)
    this.pendingDelay.reject(Error('cancelled'))
    this.pendingDelay = null
  }
  private async run(fn: () => Promise<void>): Promise<UpdateSnapshot> {
    this.assertAlive()
    if (this.busy) throw Error('Another update operation is in progress')
    this.busy = true
    this.cancelled = false
    try { await fn() }
    catch (error) {
      if (!this.disposed) {
        if (this.cancelled) Object.assign(this.snapshot, { state: 'available', progress: 0, errorCode: 'cancelled', message: 'Simulated download cancelled. No files were downloaded.' })
        else throw error
      }
    } finally { this.busy = false }
    return this.status()
  }

  async check(scenario: UpdateScenario = 'none'): Promise<UpdateSnapshot> {
    return this.run(async () => {
      if (!this.snapshot.simulated) return
      this.scenario = scenario
      Object.assign(this.snapshot, { state: 'checking', progress: 0, availableVersion: null, releaseNotes: '', errorCode: null, message: 'Simulated update check…' })
      await this.delay()
      if (this.disposed) return
      if (scenario === 'network-error') { Object.assign(this.snapshot, { state: 'error', errorCode: 'network', message: 'Simulated network failure' }); return }
      Object.assign(this.snapshot, {
        lastCheck: new Date().toISOString(), state: scenario === 'none' ? 'up-to-date' : 'available',
        availableVersion: scenario === 'none' ? null : '0.1.1',
        releaseNotes: scenario === 'none' ? '' : 'Simulated release notes; no update is downloaded.',
        message: scenario === 'none' ? 'Simulated: no update available' : 'Simulated update available',
      })
    })
  }

  download(): Promise<UpdateSnapshot> {
    const task = this.run(async () => {
      if (!this.snapshot.simulated || this.snapshot.state !== 'available') throw Error('No update available for download')
      Object.assign(this.snapshot, { state: 'downloading', progress: 0, errorCode: null, message: 'Simulated download…' })
      for (const progress of [25, 50, 75, 100]) {
        await this.delay()
        if (this.disposed) return
        if (this.cancelled) throw Error('cancelled')
        this.snapshot.progress = progress
        if (progress === 50 && this.scenario === 'interrupted') { Object.assign(this.snapshot, { state: 'error', errorCode: 'network', message: 'Simulated interrupted download' }); return }
      }
      if (this.scenario === 'verification-error') { Object.assign(this.snapshot, { state: 'error', errorCode: 'integrity', message: 'Simulated verification failure' }); return }
      Object.assign(this.snapshot, { state: 'ready', message: 'Simulated update ready; no executable was downloaded.' })
    })
    // Only an accepted download may replace the task that cancellation is awaiting.
    if (this.snapshot.state === 'downloading' && !this.downloadTask) {
      this.downloadTask = task
      void task.finally(() => { if (this.downloadTask === task) this.downloadTask = null }).catch(() => {})
    }
    return task
  }

  async cancelDownload(): Promise<UpdateSnapshot> {
    this.assertAlive()
    if (this.snapshot.state !== 'downloading' || !this.downloadTask) throw Error('No download in progress')
    this.cancelled = true
    this.stopDelay()
    await this.downloadTask
    return this.status()
  }

  async install(confirm: boolean): Promise<UpdateSnapshot> {
    return this.run(async () => {
      if (!confirm) throw Error('Explicit confirmation required')
      if (this.active()) throw Error('Disconnect the active device session first')
      if (!this.snapshot.simulated || this.snapshot.state !== 'ready') throw Error('Installation is disabled')
      Object.assign(this.snapshot, { message: 'Simulated restart confirmed; application will not restart.', state: 'idle' })
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopDelay()
    Object.assign(this.snapshot, { state: 'disabled', message: 'Update simulator stopped.' })
  }
}
