const fs = require('node:fs')
const path = require('node:path')
const { version } = require('../package.json')
const { collectUpdateArtifacts, hashFile } = require('./update-artifacts.cjs')

// Only paths emitted by the current electron-builder invocation are considered.
const targets = {
  win32: { nsis: ['setup'], portable: ['portable'], windows: ['setup', 'portable'] },
  darwin: { mac: ['dmg', 'zip'] },
  linux: { linux: ['deb', 'appimage'], deb: ['deb'], appimage: ['appimage'] }
}
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

module.exports = (platform, arch, target, artifactPaths, dir = path.join(__dirname, '..', 'release'), options = {}) => {
  const expected = targets[platform]?.[target]
  if (!expected || !['x64', 'arm64'].includes(arch)) throw Error(`Unsupported checksum request: ${platform}/${arch}/${target}`)
  if (!Array.isArray(artifactPaths)) throw Error('Current build artifact paths are required')
  const buildVersion = options.version || version
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(buildVersion)) throw Error('Invalid build version')
  const output = path.resolve(dir), prefix = `PortScope-${escape(buildVersion)}`
  const arches = escape(arch)
  const debArch = platform === 'linux' && arch === 'x64' ? '(?:x64|amd64)' : arches
  const imageArch = platform === 'linux' && arch === 'x64' ? '(?:x64|x86_64)' : arches
  const patterns = {
    setup: new RegExp(`^${prefix}-win-${arches}-setup\\.exe$`),
    portable: new RegExp(`^${prefix}-win-${arches}-portable\\.exe$`),
    dmg: new RegExp(`^${prefix}-mac-${arches}\\.dmg$`),
    zip: new RegExp(`^${prefix}-mac-${arches}\\.zip$`),
    deb: new RegExp(`^${prefix}-linux-${debArch}\\.deb$`),
    appimage: new RegExp(`^${prefix}-linux-${imageArch}\\.AppImage$`)
  }
  const discovered = artifactPaths.map(file => path.resolve(file))
  const matched = expected.map(kind => {
    const candidates = [...new Set(discovered.filter(file => path.dirname(file) === output && patterns[kind].test(path.basename(file))))]
    if (candidates.length !== 1 || !fs.existsSync(candidates[0]) || !fs.lstatSync(candidates[0]).isFile()) {
      throw Error(`Expected exactly one existing regular ${kind} artifact matching ${patterns[kind]} in ${output}; found ${candidates.length} matching paths. Current build reported: ${discovered.join(', ') || '(none)'}`)
    }
    return candidates[0]
  })
  if (options.requireUpdateMetadata) matched.push(...collectUpdateArtifacts({ platform, arch, target, version: buildVersion, artifactPaths: discovered, distributionFiles: matched, dir: output }))
  const lines = matched.map(file => `${hashFile(file)}  ${path.basename(file)}`)
  const manifest = platform === 'win32' ? 'SHA256SUMS.txt' : `SHA256SUMS-${platform === 'darwin' ? 'mac' : 'linux'}-${arch}.txt`
  fs.writeFileSync(path.join(output, manifest), lines.join('\n') + '\n')
  return matched
}
