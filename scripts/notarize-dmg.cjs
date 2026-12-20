'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createRequire } = require('node:module')

function notarizationCredentials(env) {
  const apiKeys = ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']
  const accountKeys = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']
  const hasApi = apiKeys.some(key => env[key])
  const hasAccount = accountKeys.some(key => env[key])
  if (hasApi === hasAccount) throw Error('Select exactly one complete notarization credential method')
  const required = hasApi ? apiKeys : accountKeys
  if (required.some(key => typeof env[key] !== 'string' || !env[key].trim())) throw Error('Complete notarization credentials are required for the DMG')
  return hasApi
    ? { appleApiKey: env.APPLE_API_KEY, appleApiKeyId: env.APPLE_API_KEY_ID, appleApiIssuer: env.APPLE_API_ISSUER }
    : { appleId: env.APPLE_ID, appleIdPassword: env.APPLE_APP_SPECIFIC_PASSWORD, teamId: env.APPLE_TEAM_ID }
}

/**
 * Builder 26 notarizes the app but only signs the DMG. This supported completion
 * hook runs before artifactCreated, where the publisher snapshots update hashes.
 * Stapling changes the DMG bytes, so its blockmap/updateInfo must be regenerated.
 * The installed builder's sequencing is covered by mac-release.test.cjs.
 */
async function notarizeDmgArtifact(event, dependencies = {}) {
  if (!event?.file?.endsWith('.dmg')) return
  if ((dependencies.platform || process.platform) !== 'darwin') throw Error('DMG notarization requires a native macOS release runner')
  if (!event.target || event.target.name !== 'dmg' || !event.packager || !path.isAbsolute(event.file)) throw Error('Invalid DMG artifact event')
  const output = path.resolve(event.target.outDir)
  if (path.dirname(event.file) !== output) throw Error('DMG must belong to the current target output directory')
  const stat = await fs.lstat(event.file)
  if (!stat.isFile() || stat.isSymbolicLink() || path.resolve(await fs.realpath(event.file)) !== event.file) throw Error('DMG must be a regular artifact without linked parents')
  const credentials = notarizationCredentials(dependencies.env || process.env)
  // Resolve the versions installed with builder, not an independently downloaded
  // tool. Credential values are passed in memory and never serialized as config.
  const builderRequire = createRequire(require.resolve('app-builder-lib'))
  const notarize = dependencies.notarize || builderRequire('@electron/notarize').notarize
  const createBlockmap = dependencies.createBlockmap || builderRequire('app-builder-lib/out/targets/differentialUpdateInfoBuilder').createBlockmap
  await notarize({ tool: 'notarytool', appPath: event.file, ...credentials })
  event.updateInfo = await createBlockmap(event.file, event.target, event.packager, event.safeArtifactName)
  if (!event.updateInfo?.sha512 || !Number.isSafeInteger(event.updateInfo.size) || event.updateInfo.size <= 0) throw Error('Final notarized DMG did not produce valid update information')
}

module.exports = { notarizeDmgArtifact, notarizationCredentials }
