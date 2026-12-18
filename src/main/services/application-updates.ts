import type { UpdateController } from '../ipc/updates'
import type { UpdateSnapshot } from '../../shared/contracts/updates'

interface WindowSession { attached: boolean; active: () => boolean }

/** macOS native autoUpdater is global. Keep one controller until application quit. */
export class ApplicationUpdates {
  private readonly controller: UpdateController
  private readonly sessions = new Set<WindowSession>()
  private closed = false

  constructor(create: (activeSession: () => boolean) => UpdateController) {
    this.controller = create(() => this.anyActiveSession())
  }

  private anyActiveSession(): boolean {
    let active = false
    for (const session of this.sessions) {
      const running = session.active()
      active ||= running
      // Retain closing device managers until their disconnect has actually settled.
      if (!session.attached && !running) this.sessions.delete(session)
    }
    return active
  }

  attach(active: () => boolean): UpdateController {
    if (this.closed) throw Error('Update service is disposed')
    this.anyActiveSession()
    const session: WindowSession = { attached: true, active }
    this.sessions.add(session)
    const alive = () => !this.closed && session.attached
    const assertAlive = () => { if (!alive()) throw Error('Update service is disposed') }
    const status = (): UpdateSnapshot => {
      const snapshot = this.controller.status()
      return alive() ? snapshot : { ...snapshot, state: 'disabled', message: 'Update window closed.', canCheck: false, canDownload: false, canCancel: false, canInstall: false }
    }
    const run = async (action: () => Promise<UpdateSnapshot>): Promise<UpdateSnapshot> => {
      assertAlive()
      try { await action() }
      catch (error) { if (alive()) throw error }
      // A result from an app-level operation cannot reactivate a closed window.
      return status()
    }
    return {
      status,
      check: scenario => run(() => this.controller.check(scenario)),
      download: () => run(() => this.controller.download()),
      cancelDownload: () => run(() => this.controller.cancelDownload()),
      install: confirm => run(() => this.controller.install(confirm)),
      setAutomaticChecks: enabled => { assertAlive(); return this.controller.setAutomaticChecks(enabled) },
      dispose: () => {
        if (!session.attached) return
        session.attached = false
        this.anyActiveSession()
        if (![...this.sessions].some(item => item.attached) && !this.closed && this.controller.status().canCancel) {
          // Keep the shared lock while cancellation drains; a reopened window cannot
          // race a second request against the previous updater instance.
          void this.controller.cancelDownload().catch(() => { console.warn('Update download cancellation failed during window shutdown') })
        }
      },
    }
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    this.controller.dispose()
    this.sessions.clear()
  }
}
