const fs = require('node:fs')
const path = require('node:path')
const { hashFile, validateUpdateMetadata } = require('./update-artifacts.cjs')

function stageArtifacts(dir, manifestName) {
  const root = path.resolve(dir)
  if (path.basename(manifestName) !== manifestName) throw Error('Invalid manifest name')
  const manifestPath = path.join(root, manifestName)
  const lines = fs.readFileSync(manifestPath, 'utf8').trim().split('\n')
  if (!lines.length || !lines[0]) throw Error('Checksum manifest is empty')
  const files = lines.map(line => {
    const match = /^([a-f0-9]{64})  ([^/\\]+)$/.exec(line)
    if (!match || match[2] === '.' || match[2] === '..') throw Error(`Invalid checksum entry: ${line}`)
    const file = path.join(root, match[2])
    if (!fs.lstatSync(file).isFile()) throw Error(`Not an artifact file: ${file}`)
    const actual = hashFile(file)
    if (actual !== match[1]) throw Error(`Checksum mismatch: ${match[2]}`)
    return file
  })
  if (new Set(files).size !== files.length) throw Error('Duplicate checksum entries')
  for (const file of files.filter(file => file.endsWith('.yml'))) validateUpdateMetadata(file, files.filter(item => !item.endsWith('.yml') && !item.endsWith('.blockmap')))
  const staging = fs.mkdtempSync(path.join(root, 'upload-'))
  for (const file of files) fs.copyFileSync(file, path.join(staging, path.basename(file)))
  fs.copyFileSync(manifestPath, path.join(staging, manifestName))
  return staging
}

if (require.main === module) {
  if (!process.env.GITHUB_OUTPUT) throw Error('GITHUB_OUTPUT is required')
  const platform = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : process.platform === 'linux' ? 'linux' : null
  if (!platform) throw Error(`Unsupported platform: ${process.platform}`)
  const manifest = platform === 'win' ? 'SHA256SUMS.txt' : `SHA256SUMS-${platform}-${process.arch}.txt`
  const staging = stageArtifacts(path.join(__dirname, '..', 'release'), manifest)
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `artifact_dir=${staging.replace(/\\/g, '/')}\n`)
}

module.exports = { stageArtifacts }
