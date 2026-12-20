// Bundled only by signing-lab-build.cjs, never by the ordinary application build.
import { NsisUpdater } from 'electron-updater'
import { join } from 'node:path'
import { ProductionUpdates } from '../src/main/services/production-updates'
import type { UpdateEnvironment } from '../src/main/services/update-provider-factory'
import type { UpdateController } from '../src/main/ipc/updates'

declare const __PORTSCOPE_SIGNING_LAB__: { publisher: string; certificateSha256: string; feed: string; id: string }

export function createUpdateController(env: UpdateEnvironment, activeSession: () => boolean, save: (value: boolean) => void, automaticChecks: boolean): UpdateController {
  if (!env.packaged || env.platform !== 'win32' || env.distribution !== 'nsis' || env.portable) throw Error('The signing lab supports only its isolated Windows NSIS installation')
  const configuration = __PORTSCOPE_SIGNING_LAB__
  if (configuration.feed !== 'http://127.0.0.1:43187/good/' || !configuration.publisher.startsWith('PortScope Development Only ')) throw Error('Invalid isolated signing lab configuration')
  // Keep the SDK's Authenticode verifier intact, then perform a second fail-closed
  // publisher + certificate pin check. No custom verifyUpdateCodeSignature hook.
  const updater = new NsisUpdater({ provider: 'generic', url: configuration.feed, channel: 'latest' })
  const verifier = require(join(process.resourcesPath, 'signature-verification', 'verify-signatures.cjs')) as {
    verifyWindowsFiles(files: readonly string[], policy: { publisher: string; certificateSha256: string; requireTimestamp: boolean }): Promise<unknown>
  }
  const service = new ProductionUpdates(updater, env.version, env.platform, env.arch, save, automaticChecks, {
    activeSession, installationEnabled: true,
    policy: { kind: 'signed', verifyDownloaded: async files => {
      // A short-lived disposable trust test is not a production timestamp policy.
      await verifier.verifyWindowsFiles(files, { publisher: configuration.publisher, certificateSha256: configuration.certificateSha256, requireTimestamp: false })
    } },
  })
  const status = service.status.bind(service)
  service.status = () => {
    const snapshot = status()
    return { ...snapshot, message: `[DEVELOPMENT SIGNING LAB — NOT A PRODUCTION RELEASE] ${snapshot.state === 'idle' ? 'Updates use this disposable VM’s fixed localhost feed and temporary certificate.' : snapshot.message}` }
  }
  return service
}
