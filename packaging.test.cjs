const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')

test('Windows icon contains the intended PNG resolutions', () => {
  const icon = fs.readFileSync(path.join(__dirname, 'assets', 'portscope.ico'))
  assert.equal(icon.readUInt16LE(0), 0)
  assert.equal(icon.readUInt16LE(2), 1)
  const count = icon.readUInt16LE(4), sizes = []
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16, size = icon[entry] || 256, length = icon.readUInt32LE(entry + 8), offset = icon.readUInt32LE(entry + 12)
    assert.equal(icon[entry + 1] || 256, size)
    assert.ok(offset + length <= icon.length)
    assert.deepEqual(icon.subarray(offset, offset + 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    sizes.push(size)
  }
  assert.deepEqual(sizes, [16, 24, 32, 48, 64, 128, 256])
})

test('platform checksum manifests remain separate and hash the matching artifacts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portscope-checksum-'))
  try {
    const version = require('./package.json').version
    const artifacts = [`PortScope-${version}-win-x64-setup.exe`, `PortScope-${version}-mac-arm64.zip`, `PortScope-${version}-linux-x64.deb`]
    for (const name of artifacts) fs.writeFileSync(path.join(dir, name), name)
    const write = require('./scripts/checksums.cjs')
    write('win32', 'x64', dir); write('darwin', 'arm64', dir); write('linux', 'x64', dir)
    for (const [i, manifest] of ['SHA256SUMS.txt', 'SHA256SUMS-mac-arm64.txt', 'SHA256SUMS-linux-x64.txt'].entries()) {
      const expected = crypto.createHash('sha256').update(artifacts[i]).digest('hex')
      assert.equal(fs.readFileSync(path.join(dir, manifest), 'utf8'), `${expected}  ${artifacts[i]}\n`)
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('macOS ICNS and Linux PNG icons have expected dimensions and valid entries', () => {
  const icon = fs.readFileSync(path.join(__dirname, 'assets', 'portscope.icns'))
  assert.equal(icon.toString('ascii', 0, 4), 'icns')
  assert.equal(icon.readUInt32BE(4), icon.length)
  const types = []
  for (let offset = 8; offset < icon.length;) {
    const type = icon.toString('ascii', offset, offset + 4), length = icon.readUInt32BE(offset + 4)
    assert.ok(length > 8 && offset + length <= icon.length)
    assert.deepEqual(icon.subarray(offset + 8, offset + 16), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    types.push(type); offset += length
  }
  assert.deepEqual(types, ['icp4', 'icp5', 'icp6', 'ic07', 'ic08', 'ic09', 'ic10'])
  for (const size of [16, 32, 48, 64, 128, 256, 512, 1024]) {
    const png = fs.readFileSync(path.join(__dirname, 'assets', 'icons', `${size}.png`))
    assert.equal(png.readUInt32BE(16), size); assert.equal(png.readUInt32BE(20), size)
    assert.deepEqual(fs.readFileSync(path.join(__dirname, 'assets', 'linux-icons', `${size}x${size}.png`)), png)
  }
})

test('workflow files define the expected triggers and native build matrix', () => {
  const yaml = require('js-yaml')
  const read = name => yaml.load(fs.readFileSync(path.join(__dirname, '.github', 'workflows', name), 'utf8'))
  const ci = read('ci.yml'), packaging = read('package.yml')
  assert.ok(ci.on.push.branches.includes('main'))
  assert.ok(Object.hasOwn(ci.on, 'pull_request'))
  assert.ok(Object.hasOwn(packaging.on, 'workflow_dispatch'))
  assert.equal(ci.permissions.contents, 'read')
  assert.equal(packaging.permissions.contents, 'read')
  assert.deepEqual(packaging.jobs.package.strategy.matrix.include.map(item => item.name), ['windows-x64', 'linux-x64', 'mac-x64', 'mac-arm64'])
})
