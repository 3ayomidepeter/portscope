const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { version } = require('../package.json')
const dir = path.join(__dirname, '..', 'release')
const names = [`PortScope-${version}-x64-setup.exe`, `PortScope-${version}-x64-portable.exe`]
const lines = names.filter(name => fs.existsSync(path.join(dir, name))).map(name => {
  const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex')
  return `${digest}  ${name}`
})
if (!lines.length) throw Error('No Windows artifacts found to checksum')
fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), lines.join('\n') + '\n')
