const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { version } = require('../package.json')
module.exports = (platform, arch, dir = path.join(__dirname, '..', 'release')) => {
const names = platform === 'win32' ? [`PortScope-${version}-win-x64-setup.exe`, `PortScope-${version}-win-x64-portable.exe`] : platform === 'darwin' ? [`PortScope-${version}-mac-${arch}.dmg`, `PortScope-${version}-mac-${arch}.zip`] : [`PortScope-${version}-linux-x64.deb`, `PortScope-${version}-linux-x64.AppImage`]
const lines = names.filter(name => fs.existsSync(path.join(dir, name))).map(name => {
  const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex')
  return `${digest}  ${name}`
})
if (!lines.length) throw Error('No artifacts found to checksum')
const manifest = platform === 'win32' ? 'SHA256SUMS.txt' : `SHA256SUMS-${platform === 'darwin' ? 'mac' : 'linux'}-${arch}.txt`
fs.writeFileSync(path.join(dir, manifest), lines.join('\n') + '\n')
}
