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

function createUpdateFixture(dir, platform, arch, target, version = '0.1.1') {
  const yaml = require('js-yaml'), { hashFile, metadataName } = require('./scripts/update-artifacts.cjs')
  const suffixes = platform === 'win32' ? [`win-${arch}-setup.exe`, `win-${arch}-portable.exe`]
    : platform === 'darwin' ? [`mac-${arch}.dmg`, `mac-${arch}.zip`]
      : [`linux-${arch === 'x64' ? 'amd64' : arch}.deb`, `linux-${arch === 'x64' ? 'x86_64' : arch}.AppImage`]
  const distributions = suffixes.map(suffix => path.join(dir, `PortScope-${version}-${suffix}`))
  for (const file of distributions) fs.writeFileSync(file, `generated:${path.basename(file)}`)
  const updatable = distributions.filter(file => !file.endsWith('-portable.exe'))
  const blockmaps = platform === 'linux' ? [] : updatable.map(file => `${file}.blockmap`)
  for (const file of blockmaps) fs.writeFileSync(file, 'generated blockmap')
  const files = updatable.map(file => ({ url: path.basename(file), sha512: hashFile(file, 'sha512', 'base64'), size: fs.statSync(file).size }))
  const metadata = path.join(dir, metadataName(platform, arch))
  const info = { version, files, path: files[0].url, sha512: files[0].sha512, releaseDate: '2026-01-01T00:00:00.000Z' }
  fs.writeFileSync(metadata, yaml.dump(info))
  return { platform, arch, target, version, distributions, blockmaps, metadata, info, artifacts: [...distributions, ...blockmaps, metadata] }
}

test('update checksums and upload staging retain current metadata and blockmaps for all platforms', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portscope-update-artifacts-'))
  try {
    const write = require('./scripts/checksums.cjs'), { stageArtifacts } = require('./scripts/stage-artifacts.cjs')
    const originalPackage = fs.readFileSync(path.join(__dirname, 'package.json'))
    for (const [platform, arch, target] of [['win32', 'x64', 'windows'], ['darwin', 'x64', 'mac'], ['darwin', 'arm64', 'mac'], ['linux', 'x64', 'linux'], ['linux', 'arm64', 'linux']]) {
      const fixture = createUpdateFixture(dir, platform, arch, target)
      fs.writeFileSync(path.join(dir, 'stale.blockmap'), 'previous build')
      fs.writeFileSync(path.join(dir, 'latest-old.yml'), 'previous build')
      const output = write(platform, arch, target, fixture.artifacts, dir, { version: fixture.version, requireUpdateMetadata: true })
      assert.deepEqual(new Set(output), new Set(fixture.artifacts))
      const manifest = platform === 'win32' ? 'SHA256SUMS.txt' : `SHA256SUMS-${platform === 'darwin' ? 'mac' : 'linux'}-${arch}.txt`
      const staged = stageArtifacts(dir, manifest)
      assert.deepEqual(fs.readdirSync(staged).sort(), [...fixture.artifacts.map(file => path.basename(file)), manifest].sort())
      assert.ok(fs.readFileSync(path.join(staged, manifest), 'utf8').includes(path.basename(fixture.metadata)))
    }
    assert.deepEqual(fs.readFileSync(path.join(__dirname, 'package.json')), originalPackage)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('update artifacts reject missing metadata, stale references, corrupted payloads and absent blockmaps', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portscope-update-invalid-'))
  try {
    const yaml = require('js-yaml'), write = require('./scripts/checksums.cjs')
    const fixture = createUpdateFixture(dir, 'win32', 'x64', 'windows')
    const run = files => write('win32', 'x64', 'windows', files, dir, { version: fixture.version, requireUpdateMetadata: true })
    assert.throws(() => run(fixture.artifacts.filter(file => file !== fixture.metadata)), /Expected current-build update metadata latest.yml.*Current build reported:/)
    assert.throws(() => run(fixture.artifacts.filter(file => !file.endsWith('.blockmap'))), /Expected current-build blockmap/)
    const altered = info => fs.writeFileSync(fixture.metadata, yaml.dump(info))
    altered({ ...fixture.info, version: '0.1.0' })
    assert.throws(() => run(fixture.artifacts), /version mismatch/)
    altered({ ...fixture.info, files: [{ ...fixture.info.files[0], url: '../outside.exe' }] })
    assert.throws(() => run(fixture.artifacts), /Invalid update artifact URL/)
    altered({ ...fixture.info, files: [{ ...fixture.info.files[0], url: 'PortScope-0.1.0-win-x64-setup.exe' }] })
    assert.throws(() => run(fixture.artifacts), /artifact absent from this build/)
    altered({ ...fixture.info, files: [{ ...fixture.info.files[0], size: 1 }] })
    assert.throws(() => run(fixture.artifacts), /size mismatch/)
    altered(fixture.info)
    fs.appendFileSync(fixture.distributions[0], 'corruption')
    assert.throws(() => run(fixture.artifacts), /SHA-512 mismatch/)
    assert.equal(fs.existsSync(path.join(dir, 'SHA256SUMS.txt')), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('artifact staging independently validates metadata references after verifying the manifest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portscope-update-stage-'))
  try {
    const yaml = require('js-yaml'), { hashFile } = require('./scripts/update-artifacts.cjs'), { stageArtifacts } = require('./scripts/stage-artifacts.cjs')
    const fixture = createUpdateFixture(dir, 'darwin', 'arm64', 'mac')
    const manifest = 'SHA256SUMS-mac-arm64.txt'
    fs.writeFileSync(fixture.metadata, yaml.dump({ ...fixture.info, files: [{ ...fixture.info.files[0], sha512: Buffer.alloc(64).toString('base64') }] }))
    fs.writeFileSync(path.join(dir, manifest), fixture.artifacts.map(file => `${hashFile(file)}  ${path.basename(file)}`).join('\n') + '\n')
    assert.throws(() => stageArtifacts(dir, manifest), /SHA-512 mismatch/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('packaging prepares fixed release metadata with separate macOS architecture channels and never publishes', () => {
  const yaml = require('js-yaml')
  const config = yaml.load(fs.readFileSync(path.join(__dirname, 'electron-builder.yml'), 'utf8'))
  assert.deepEqual(config.publish, { provider: 'github', owner: '3ayomidepeter', repo: 'portscope', private: false, channel: 'latest' })
  assert.equal(config.mac.publish.channel, 'latest-${arch}')
  assert.equal(config.mac.publish.repo, config.publish.repo)
  assert.equal(config.generateUpdatesFilesForAllChannels, false)
  assert.equal(config.detectUpdateChannel, false)
  const wrapper = fs.readFileSync(path.join(__dirname, 'scripts/package.cjs'), 'utf8')
  assert.match(wrapper, /publish: 'never'/)
  assert.match(wrapper, /requireUpdateMetadata: true/)
  assert.match(wrapper, /portscopeDistribution: distribution/)
})

test('build artifact capture retains late channel metadata and propagates packaging failures', async () => {
  const { buildWithArtifacts } = require('./scripts/build-with-artifacts.cjs')
  class FakePackager {
    onArtifactCreated(listener) { this.listener = listener }
  }
  const options = { publish: 'never', targets: new Map() }
  const files = await buildWithArtifacts(options, {
    Packager: FakePackager,
    async build(received, packager) {
      assert.equal(received, options)
      packager.listener({ file: 'current-setup.exe' })
      const earlyResult = ['current-setup.exe']
      await Promise.resolve()
      // Mirrors channel YAML being emitted only during builder finalization.
      packager.listener({ file: 'latest.yml' })
      packager.listener({ file: 'current-setup.exe.blockmap' })
      return earlyResult
    },
  })
  assert.deepEqual(new Set(files), new Set(['current-setup.exe', 'latest.yml', 'current-setup.exe.blockmap'].map(file => path.resolve(file))))
  await assert.rejects(buildWithArtifacts(options, { Packager: FakePackager, async build() { throw Error('Native packaging failed') } }), /Native packaging failed/)
  await assert.rejects(buildWithArtifacts({ ...options, publish: 'always' }), /explicitly disable publishing/)
})

test('isolated update fixture replaces the GitHub provider without inheriting incompatible keys', async () => {
  const { createRequire } = require('node:module')
  const builderRequire = createRequire(require.resolve('electron-builder'))
  const { getConfig, validateConfiguration } = builderRequire('app-builder-lib/out/util/config/config')
  const { fixtureConfiguration } = require('./scripts/update-e2e-build.cjs')
  const source = fs.readFileSync(path.join(__dirname, 'electron-builder.yml'), 'utf8')
  const output = path.join(__dirname, 'release', 'update-e2e', 'configuration-test-only')
  const config = await getConfig(__dirname, null, fixtureConfiguration('0.1.1', output))
  assert.deepEqual(config.publish, [{ provider: 'generic', url: 'http://127.0.0.1:1/isolated-test-only/', channel: 'latest' }])
  assert.equal(config.extraMetadata.version, '0.1.1')
  assert.equal(config.extraMetadata.portscopeDistribution, 'nsis')
  assert.equal(config.compression, 'store')
  assert.equal(config.directories.output, output)
  assert.equal(config.nsis.oneClick, false)
  assert.equal(config.asar, true)
  await validateConfiguration(config, { isEnabled: false })
  assert.equal(fs.readFileSync(path.join(__dirname, 'electron-builder.yml'), 'utf8'), source)
})
