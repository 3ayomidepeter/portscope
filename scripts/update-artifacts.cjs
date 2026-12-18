const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const yaml = require('js-yaml')

// Stream through a bounded buffer: installers can be much larger than the JS heap.
function hashFile(file, algorithm = 'sha256', encoding = 'hex') {
  const fd = fs.openSync(file, 'r'), hash = crypto.createHash(algorithm)
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  try {
    let length
    while ((length = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, length))
    return hash.digest(encoding)
  } finally { fs.closeSync(fd) }
}

function regularFile(file) {
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) throw Error(`Expected an existing regular artifact file: ${file}`)
}

function metadataName(platform, arch) {
  if (platform === 'win32') return 'latest.yml'
  if (platform === 'darwin') return `latest-${arch}-mac.yml`
  if (platform === 'linux') return `latest-linux${arch === 'x64' ? '' : `-${arch}`}.yml`
  throw Error(`Unsupported update metadata platform: ${platform}`)
}

// Release URLs must identify current, adjacent artifacts, never a remote URL or path.
function validateUpdateMetadata(file, allowedFiles, expectedVersion) {
  regularFile(file)
  if (fs.statSync(file).size > 1024 * 1024) throw Error(`Update metadata is too large: ${file}`)
  const info = yaml.load(fs.readFileSync(file, 'utf8'), { schema: yaml.JSON_SCHEMA })
  if (!info || typeof info !== 'object' || typeof info.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(info.version)) throw Error(`Invalid update metadata version: ${file}`)
  if (expectedVersion !== undefined && info.version !== expectedVersion) throw Error(`Update metadata version mismatch: expected ${expectedVersion}, found ${info.version}`)
  if (!Array.isArray(info.files) || info.files.length === 0) throw Error(`Update metadata has no files: ${file}`)
  const allowed = new Set(allowedFiles.map(item => path.resolve(item)))
  const referenced = new Set()
  for (const entry of info.files) {
    if (!entry || typeof entry.url !== 'string' || !/^[0-9A-Za-z._-]+$/.test(entry.url) || entry.url === '.' || entry.url === '..') throw Error(`Invalid update artifact URL in ${file}`)
    const artifact = path.join(path.dirname(file), entry.url)
    if (!allowed.has(artifact)) throw Error(`Update metadata references an artifact absent from this build: ${entry.url}`)
    if (referenced.has(artifact)) throw Error(`Duplicate update artifact reference: ${entry.url}`)
    regularFile(artifact)
    if (typeof entry.sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(entry.sha512) || hashFile(artifact, 'sha512', 'base64') !== entry.sha512) throw Error(`Update metadata SHA-512 mismatch: ${entry.url}`)
    if (entry.size !== undefined && (!Number.isSafeInteger(entry.size) || entry.size !== fs.statSync(artifact).size)) throw Error(`Update metadata size mismatch: ${entry.url}`)
    referenced.add(artifact)
  }
  if (info.path !== undefined) {
    const legacy = info.files.find(item => item.url === info.path)
    if (!legacy || legacy.sha512 !== info.sha512) throw Error(`Update metadata legacy reference mismatch: ${file}`)
  }
  return { info, referenced: [...referenced] }
}

function collectUpdateArtifacts({ platform, arch, target, version, artifactPaths, distributionFiles, dir }) {
  if (target === 'portable' || target === 'dir') return []
  const root = path.resolve(dir)
  const current = new Set(artifactPaths.map(file => path.resolve(file)))
  const name = metadataName(platform, arch), metadata = path.join(root, name)
  if (!current.has(metadata)) throw Error(`Expected current-build update metadata ${name} in ${root}. Current build reported: ${[...current].join(', ') || '(none)'}`)
  const { referenced } = validateUpdateMetadata(metadata, distributionFiles, version)
  const updatable = distributionFiles.filter(file => !file.endsWith('-portable.exe'))
  for (const file of updatable) if (!referenced.includes(file)) throw Error(`Update metadata is missing current artifact: ${path.basename(file)}`)
  const support = [metadata]
  for (const file of updatable) {
    // NSIS, macOS DMG and ZIP produce external blockmaps; AppImage embeds its map.
    const blockmap = `${file}.blockmap`
    const required = platform === 'darwin' || (platform === 'win32' && file.endsWith('-setup.exe'))
    if (required && !current.has(blockmap)) throw Error(`Expected current-build blockmap ${path.basename(blockmap)}. Current build reported: ${[...current].join(', ')}`)
    if (current.has(blockmap)) { regularFile(blockmap); support.push(blockmap) }
  }
  return support
}

module.exports = { collectUpdateArtifacts, hashFile, metadataName, validateUpdateMetadata }
