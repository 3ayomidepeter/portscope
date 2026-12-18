import { AppImageUpdater, MacUpdater, NsisUpdater } from 'electron-updater'
import electron from 'electron'
import { ProductionUpdates } from './production-updates'
import { UpdateService } from './update-service'
import { ApplicationUpdates } from './application-updates'
import type { UpdateController } from '../ipc/updates'

export const officialReleaseFeed = Object.freeze({ provider: 'github' as const, owner: '3ayomidepeter', repo: 'portscope', private: false })
let macUpdates: ApplicationUpdates | undefined
export interface UpdateEnvironment {
  packaged: boolean; version: string; platform: string; arch: string
  distribution: unknown; portable: boolean; appImage: boolean
}
export function updateMode(env: UpdateEnvironment): 'simulation' | 'nsis' | 'mac' | 'appimage' | 'manual' {
  if (!env.packaged) return 'simulation'
  if (env.platform === 'win32' && env.distribution === 'nsis' && !env.portable) return 'nsis'
  if (env.platform === 'darwin' && env.distribution === 'mac') return 'mac'
  if (env.platform === 'linux' && env.appImage && ['appimage', 'deb'].includes(String(env.distribution))) return 'appimage'
  return 'manual'
}

export function createUpdateController(env: UpdateEnvironment, activeSession: () => boolean, save: (value: boolean) => void, automaticChecks: boolean): UpdateController {
  const mode = updateMode(env)
  if (mode === 'simulation') return new UpdateService(env.version, env.platform, env.arch, true, activeSession, save, automaticChecks)
  if (mode === 'mac') {
    if (!macUpdates) {
      macUpdates = new ApplicationUpdates(active => new ProductionUpdates(
        new MacUpdater({ ...officialReleaseFeed, channel: `latest-${env.arch}` }),
        env.version, env.platform, env.arch, save, automaticChecks,
        { activeSession: active, policy: { kind: 'disabled' }, installationEnabled: false },
      ))
      electron.app.once('will-quit', () => macUpdates?.dispose())
    }
    return macUpdates.attach(activeSession)
  }
  const updater = mode === 'nsis' ? new NsisUpdater(officialReleaseFeed)
    : mode === 'appimage' ? new AppImageUpdater(officialReleaseFeed) : null
  // No environment variable, renderer input or preference can enable installation.
  return new ProductionUpdates(updater, env.version, env.platform, env.arch, save, automaticChecks, { activeSession, policy: { kind: 'disabled' }, installationEnabled: false })
}
