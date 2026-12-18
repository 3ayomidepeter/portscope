// Generates isolated, unsigned artifacts without editing package.json or the lockfile.
const fs = require('node:fs')
const path = require('node:path')
const { hashFile: digest } = require('./update-artifacts.cjs')
const { buildWithArtifacts } = require('./build-with-artifacts.cjs')

const root = path.resolve(__dirname, '..')
function fixtureConfiguration(version, output) {
  return {
    // Disable outer NSIS wrapper compression; the differential-aware inner 7z remains compressed.
    compression: 'store',
    directories: { output },
    extraMetadata: { version, portscopeDistribution: 'nsis' },
    // An array replaces the root GitHub object in builder's config merge. A plain
    // generic object would inherit incompatible GitHub owner/repo/private keys.
    // The unreachable placeholder is confined to these isolated test packages.
    publish: [{ provider: 'generic', url: 'http://127.0.0.1:1/isolated-test-only/', channel: 'latest' }],
  }
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('The isolated NSIS integration fixture requires a Windows x64 host')
  if (!fs.existsSync(path.join(root, 'out/main/index.js'))) throw Error('Run npm run build before generating update fixtures')
  const original = { package: digest(path.join(root, 'package.json')), lock: digest(path.join(root, 'package-lock.json')) }
  const outputRoot = path.join(root, 'release', 'update-e2e')
  fs.mkdirSync(outputRoot, { recursive: true })
  const session = fs.mkdtempSync(path.join(outputRoot, 'run-'))
  const manifest = { createdAt: new Date().toISOString(), sourceVersion: require('../package.json').version, compression: 'store', original, session, builds: [] }
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'
  // Avoid inherited compression-level changes; differential-aware payload compression still applies.
  delete process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL
  for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD', 'CSC_NAME', 'WIN_CSC_NAME', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']) delete process.env[key]
  const { createTargets, Platform } = require('electron-builder')
  try {
    for (const version of ['0.1.0', '0.1.1']) {
      const output = path.join(session, version)
      console.log(`Building isolated PortScope ${version}: ${output}`)
      const artifactPaths = await buildWithArtifacts({
        projectDir: root,
        targets: createTargets([Platform.WINDOWS], 'nsis', 'x64'),
        publish: 'never',
        config: fixtureConfiguration(version, output),
      })
      require('./checksums.cjs')('win32', 'x64', 'nsis', artifactPaths, output, { version, requireUpdateMetadata: true })
      const metadata = path.join(output, 'latest.yml')
      if (!fs.existsSync(metadata)) throw Error(`No generated update metadata: ${metadata}`)
      const executable = path.join(output, 'win-unpacked', 'PortScope.exe')
      if (!fs.statSync(executable).isFile()) throw Error(`Missing isolated application: ${executable}`)
      const artifacts = artifactPaths.filter(file => /\.exe$/.test(file)).map(file => ({ path: path.resolve(file), size: fs.statSync(file).size, sha256: digest(file) }))
      if (!artifacts.length) throw Error('No NSIS artifact generated')
      manifest.builds.push({ version, output, metadata, executable, artifacts })
      fs.writeFileSync(path.join(session, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
    }
    fs.writeFileSync(path.join(outputRoot, 'latest-run.json'), JSON.stringify({ manifest: path.join(session, 'manifest.json') }, null, 2) + '\n')
    console.log(`UPDATE_E2E_MANIFEST=${path.join(session, 'manifest.json')}`)
  } finally {
    if (digest(path.join(root, 'package.json')) !== original.package || digest(path.join(root, 'package-lock.json')) !== original.lock) throw Error('Project package metadata changed during isolated builds')
  }
}

module.exports = { fixtureConfiguration }
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
