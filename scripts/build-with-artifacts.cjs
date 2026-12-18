const path = require('node:path')
const { createRequire } = require('node:module')

/**
 * Builder 26 snapshots its returned artifactPaths before writing channel YAML.
 * Observe the installed builder's public artifact event until build() (including
 * its publish-manager finalization) resolves. Never infer current files by glob.
 */
async function buildWithArtifacts(options, builder) {
  if (options.publish !== 'never') throw Error('Preview builds must explicitly disable publishing')
  if (!options.targets) throw Error('Explicit native build targets are required')
  const installedBuilder = builder || createRequire(require.resolve('electron-builder'))('app-builder-lib')
  const packager = new installedBuilder.Packager(options)
  const emitted = new Set()
  packager.onArtifactCreated(event => { if (event.file) emitted.add(path.resolve(event.file)) })
  const returned = await installedBuilder.build(options, packager)
  for (const file of returned) emitted.add(path.resolve(file))
  return [...emitted]
}

module.exports = { buildWithArtifacts }
