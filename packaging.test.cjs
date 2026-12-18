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
    const artifacts = [`PortScope-${version}-win-x64-setup.exe`, `PortScope-${version}-mac-arm64.zip`, `PortScope-${version}-linux-amd64.deb`]
    for (const name of artifacts) fs.writeFileSync(path.join(dir, name), name)
    const write = require('./scripts/checksums.cjs')
    write('win32', 'x64', 'nsis', [path.join(dir, artifacts[0])], dir)
    const dmg = `PortScope-${version}-mac-arm64.dmg`
    fs.writeFileSync(path.join(dir, dmg), dmg)
    write('darwin', 'arm64', 'mac', [path.join(dir, artifacts[1]), path.join(dir, dmg)], dir)
    write('linux', 'x64', 'deb', [path.join(dir, artifacts[2])], dir)
    for (const [i, manifest] of ['SHA256SUMS.txt', 'SHA256SUMS-mac-arm64.txt', 'SHA256SUMS-linux-x64.txt'].entries()) {
      const expected = crypto.createHash('sha256').update(artifacts[i]).digest('hex')
      assert.ok(fs.readFileSync(path.join(dir, manifest), 'utf8').includes(`${expected}  ${artifacts[i]}\n`))
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('checksums include only current build artifacts for every supported platform and architecture', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portscope-platforms-'))
  try {
    const version = require('./package.json').version, write = require('./scripts/checksums.cjs')
    const cases = [
      ['linux', 'x64', 'linux', [`PortScope-${version}-linux-amd64.deb`, `PortScope-${version}-linux-x86_64.AppImage`], 'SHA256SUMS-linux-x64.txt'],
      ['linux', 'arm64', 'linux', [`PortScope-${version}-linux-arm64.deb`, `PortScope-${version}-linux-arm64.AppImage`], 'SHA256SUMS-linux-arm64.txt'],
      ['win32', 'x64', 'windows', [`PortScope-${version}-win-x64-setup.exe`, `PortScope-${version}-win-x64-portable.exe`], 'SHA256SUMS.txt'],
      ['win32', 'arm64', 'windows', [`PortScope-${version}-win-arm64-setup.exe`, `PortScope-${version}-win-arm64-portable.exe`], 'SHA256SUMS.txt'],
      ['darwin', 'x64', 'mac', [`PortScope-${version}-mac-x64.dmg`, `PortScope-${version}-mac-x64.zip`], 'SHA256SUMS-mac-x64.txt'],
      ['darwin', 'arm64', 'mac', [`PortScope-${version}-mac-arm64.dmg`, `PortScope-${version}-mac-arm64.zip`], 'SHA256SUMS-mac-arm64.txt']
    ]
    for (const [platform, arch, target, names, manifest] of cases) {
      const files = names.map(name => { const file = path.join(dir, name); fs.writeFileSync(file, `payload:${name}`); return file })
      fs.writeFileSync(path.join(dir, manifest), 'old checksum manifest\n')
      fs.writeFileSync(path.join(dir, `PortScope-${version}-linux-x64.deb`), 'stale')
      const output = write(platform, arch, target, [...files, path.join(dir, manifest), `${files[0]}.blockmap`], dir)
      assert.deepEqual(new Set(output), new Set(files))
      const lines = fs.readFileSync(path.join(dir, manifest), 'utf8').trim().split('\n')
      assert.equal(lines.length, names.length)
      for (const name of names) assert.ok(lines.includes(`${crypto.createHash('sha256').update(`payload:${name}`).digest('hex')}  ${name}`))
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('checksums reject missing, stale, invalid, duplicate and non-file artifacts with diagnostics', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portscope-missing-'))
  try {
    const version = require('./package.json').version, write = require('./scripts/checksums.cjs')
    const deb = path.join(dir, `PortScope-${version}-linux-amd64.deb`)
    const image = path.join(dir, `PortScope-${version}-linux-x86_64.AppImage`)
    fs.writeFileSync(deb, 'old deb'); fs.writeFileSync(image, 'current image')
    const staleManifest = path.join(dir, 'SHA256SUMS-linux-x64.txt')
    fs.writeFileSync(staleManifest, 'previous manifest')
    assert.throws(() => write('linux', 'x64', 'linux', [image], dir), /deb artifact matching.*Current build reported:/)
    assert.equal(fs.readFileSync(staleManifest, 'utf8'), 'previous manifest')
    const invalid = path.join(dir, `PortScope-${version}-linux-amd64.deb.tmp`)
    fs.writeFileSync(invalid, 'invalid')
    assert.throws(() => write('linux', 'x64', 'linux', [image, invalid], dir), /deb artifact matching/)
    const duplicate = path.join(dir, `PortScope-${version}-linux-x64.deb`)
    fs.writeFileSync(duplicate, 'duplicate')
    assert.throws(() => write('linux', 'x64', 'linux', [image, deb, duplicate], dir), /found 2/)
    fs.unlinkSync(deb); fs.mkdirSync(deb)
    assert.throws(() => write('linux', 'x64', 'linux', [image, deb], dir), /deb artifact matching/)
    assert.throws(() => write('linux', 'x64', 'linux', [image, path.join(dir, 'missing.deb')], dir), /Current build reported:/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('upload staging verifies checksums and excludes stale files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portscope-upload-'))
  try {
    const { stageArtifacts } = require('./scripts/stage-artifacts.cjs')
    const name = `PortScope-${require('./package.json').version}-linux-amd64.deb`
    fs.writeFileSync(path.join(dir, name), 'correct')
    fs.writeFileSync(path.join(dir, 'stale.exe'), 'old')
    const digest = crypto.createHash('sha256').update('correct').digest('hex')
    const manifest = 'SHA256SUMS-linux-x64.txt'
    fs.writeFileSync(path.join(dir, manifest), `${digest}  ${name}\n`)
    const staged = stageArtifacts(dir, manifest)
    assert.deepEqual(fs.readdirSync(staged).sort(), [name, manifest].sort())
    fs.writeFileSync(path.join(dir, name), 'tampered')
    assert.throws(() => stageArtifacts(dir, manifest), /Checksum mismatch/)
    fs.writeFileSync(path.join(dir, manifest), `${digest}  ../outside\n`)
    assert.throws(() => stageArtifacts(dir, manifest), /Invalid checksum entry/)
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
  const matrix = packaging.jobs.package.strategy.matrix.include
  assert.equal(matrix.find(item => item.name === 'mac-x64').runner, 'macos-15-intel')
  assert.equal(matrix.find(item => item.name === 'mac-arm64').runner, 'macos-15')
  const upload = packaging.jobs.package.steps.find(step => step.uses?.startsWith('actions/upload-artifact@'))
  assert.equal(upload.with.path, '${{ steps.stage.outputs.artifact_dir }}/')
  assert.ok(packaging.jobs.package.steps.some(step => step.id === 'stage' && step.run === 'node scripts/stage-artifacts.cjs'))
  const config = yaml.load(fs.readFileSync(path.join(__dirname, 'electron-builder.yml'), 'utf8'))
  assert.equal(config.linux.syncDesktopName, true)
  assert.deepEqual(config.win.target.map(item => item.target), ['nsis', 'portable'])
  assert.ok(packaging.jobs.package.steps.some(step => step.run === 'npm run dist:windows'))
  assert.equal(require('./package.json').desktopName, 'com.portscope.desktop.desktop')
  assert.equal(require('./package.json').author, 'Ayomide Olowooje Peter')
})

test('Linux workflows prepare the sandbox before Electron and retain graphical native checks', () => {
  const yaml = require('js-yaml')
  for (const name of ['ci.yml', 'package.yml']) {
    const workflow = yaml.load(fs.readFileSync(path.join(__dirname, '.github', 'workflows', name), 'utf8'))
    const steps = Object.values(workflow.jobs)[0].steps
    const install = steps.findIndex(step => step.run === 'npm ci')
    const setup = steps.findIndex(step => step.run === 'bash scripts/ci-linux-sandbox.sh')
    assert.ok(install >= 0 && setup > install)
    assert.equal(steps[setup].if, "runner.os == 'Linux'")
    const firstElectron = steps.findIndex(step => /npm (?:test|run (?:smoke|dist:linux|verify:native))/.test(step.run || ''))
    assert.ok(firstElectron > setup)
    assert.ok(steps.some(step => /xvfb-run -a npm run (?:smoke|verify:native)/.test(step.run || '')))
    assert.ok(steps.every(step => !step['continue-on-error'] && !String(step.run || '').includes('--no-sandbox')))
  }
  const script = fs.readFileSync(path.join(__dirname, 'scripts', 'ci-linux-sandbox.sh'), 'utf8')
  assert.ok(script.indexOf('npx --no-install install-electron') < script.indexOf('sudo -n /usr/bin/python3'))
  assert.ok(script.indexOf('official_helper=') < script.indexOf('sudo -n /usr/bin/python3'))
  assert.match(script, /RUNNER_ENVIRONMENT[^\n]*github-hosted/)
  assert.match(script, /os\.O_NOFOLLOW/)
  assert.match(script, /os\.fchown\(fd, 0, 0\)/)
  assert.match(script, /os\.fchmod\(fd, 0o4755\)/)
  assert.match(script, /0:0:4755:1/)
  assert.ok(!script.includes('--no-sandbox'))
})
