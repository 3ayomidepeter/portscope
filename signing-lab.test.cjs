const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { testTempRoot } = require('./scripts/test-temp.cjs')
const { validateState, labConfiguration, LAB_FEED, LAB_ID } = require('./scripts/signing-lab.cjs')
const { configSource, validateLabUpdateConfig, windowsCodeFiles, validateLabCredentials } = require('./scripts/signing-lab-build.cjs')
const { scenarios, validateManifest, validateReleaseDirectory, startLabServer } = require('./scripts/signing-lab-server.cjs')

function fixture() {
  const directory = path.join(testTempRoot(), 'portscope-lab-configuration-only')
  const id = 'a'.repeat(32)
  return { kind: 'DISPOSABLE-VM-ONLY', id, computerName: os.hostname(), directory, pfxPath: path.join(directory, 'development-only.pfx'), publisher: `PortScope Development Only ${id}`, thumbprint: 'B'.repeat(40), certificateSha256: 'C'.repeat(64), expiresAt: new Date(Date.now() + 86400000).toISOString() }
}

test('lab state rejects unacknowledged host, expired certificates and credential path escape', () => {
  const state = fixture()
  assert.equal(validateState(state).publisher, state.publisher)
  for (const change of [{ kind: 'production' }, { computerName: 'UNRELATED-HOST' }, { expiresAt: '2000-01-01' }, { publisher: 'Real Company' }, { pfxPath: path.join(state.directory, '..', 'production.pfx') }, { certificateSha256: 'invalid' }]) assert.throws(() => validateState({ ...state, ...change }))
})

test('lab build config requires signatures and keeps identity, feed and resources separate', () => {
  const state = fixture(), config = labConfiguration(state, '0.1.0', '/temporary/output', '/temporary/bundle')
  assert.equal(config.appId, LAB_ID)
  assert.notEqual(config.appId, 'com.portscope.desktop')
  assert.equal(config.forceCodeSigning, true)
  assert.equal(config.win.verifyUpdateCodeSignature, true)
  assert.deepEqual(config.win.signExts, ['.dll', '.node'])
  assert.ok(config.win.files.some(pattern => pattern.includes('prebuilds')))
  assert.equal(config.win.signtoolOptions.publisherName, state.publisher)
  assert.equal(config.publish[0].url, LAB_FEED)
  assert.equal(config.extraMetadata.portscopeSigningLab, state.id)
  assert.equal(config.extraResources.length, 2)
  assert.equal(config.nsis.shortcutName, 'PortScope Signing Lab')
  assert.equal(config.nsis.uninstallDisplayName, 'PortScope Signing Lab')
  assert.equal(config.nsis.deleteAppDataOnUninstall, false)
  const installer = fs.readFileSync(config.nsis.include, 'utf8')
  assert.ok(installer.includes('CreateShortCut "$DESKTOP\\${SHORTCUT_NAME}.lnk"'))
  assert.ok(installer.includes('Delete "$DESKTOP\\${SHORTCUT_NAME}.lnk"'))
  assert.ok(!installer.includes('$DESKTOP\\PortScope.lnk'))
  const builderNsis = fs.readFileSync(require.resolve('app-builder-lib/out/targets/nsis/NsisTarget'), 'utf8')
  assert.ok(builderNsis.includes('defines.SHORTCUT_NAME = commonOptions.shortcutName'))
  assert.equal(JSON.stringify(config).includes(state.pfxPath), false)
  assert.throws(() => labConfiguration(state, '9.9.9', '/temporary/output', '/temporary/bundle'))
})

test('installed electron-builder accepts the isolated lab signing configuration without inherited feed keys', async () => {
  const { createRequire } = require('node:module')
  const builderRequire = createRequire(require.resolve('electron-builder'))
  const { getConfig, validateConfiguration } = builderRequire('app-builder-lib/out/util/config/config')
  const configuration = labConfiguration(fixture(), '0.1.1', path.join(__dirname, 'release/signing-lab/configuration-only'), path.join(__dirname, 'release/signing-lab/configuration-only/out'))
  const directory = fs.mkdtempSync(path.join(testTempRoot(), 'portscope-lab-builder-config-'))
  try {
    const file = path.join(directory, 'builder.lab.json')
    fs.writeFileSync(file, JSON.stringify(configuration))
    const config = await getConfig(__dirname, file, null)
    assert.deepEqual(config.publish, [{ provider: 'generic', url: LAB_FEED, channel: 'latest' }])
    assert.equal(config.nsis.oneClick, false)
    assert.equal(config.nsis.perMachine, false)
    assert.equal(config.asar, true)
    assert.ok(config.files.some(item => item.from === configuration.files[0].from && item.to === 'out'))
    assert.ok(!JSON.stringify(config.files).includes('out/**/*'))
    await validateConfiguration(config, { isEnabled: false })
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

test('only the explicit lab config aliases the main provider and embeds public certificate identity', () => {
  const state = fixture(), source = configSource(state, path.join(testTempRoot(), 'lab-out'))
  assert.match(source, /signing-lab-provider\.ts/)
  assert.match(source, /signing-lab-entry\.ts/)
  assert.ok(source.includes(state.certificateSha256))
  assert.ok(!source.includes(state.pfxPath))
  assert.ok(!fs.readFileSync('electron.vite.config.ts', 'utf8').includes('signing-lab'))
  const provider = fs.readFileSync('scripts/signing-lab-provider.ts', 'utf8')
  assert.match(provider, /new NsisUpdater/)
  assert.match(provider, /verifyWindowsFiles/)
  assert.ok(!/verifyUpdateCodeSignature\s*=/.test(provider))
  assert.ok(!/process\.env/.test(provider))
})

test('generated lab updater config requires publisher authentication and inventories native code for verification', () => {
  const yaml = require('js-yaml'), state = fixture()
  const directory = fs.mkdtempSync(path.join(testTempRoot(), 'portscope-lab-config-'))
  try {
    const config = path.join(directory, 'app-update.yml')
    const valid = { provider: 'generic', url: LAB_FEED, channel: 'latest', publisherName: [state.publisher] }
    fs.writeFileSync(config, yaml.dump(valid))
    assert.equal(validateLabUpdateConfig(config, state).publisherName[0], state.publisher)
    for (const change of [{ publisherName: [] }, { publisherName: ['Other publisher'] }, { publisherName: undefined }, { url: 'https://example.invalid/' }]) {
      fs.writeFileSync(config, yaml.dump({ ...valid, ...change }))
      assert.throws(() => validateLabUpdateConfig(config, state), /exact lab feed and expected publisher/)
    }
    const native = path.join(directory, 'resources', 'prebuilds', 'win32-x64')
    fs.mkdirSync(native, { recursive: true })
    for (const file of [path.join(directory, 'app.exe'), path.join(directory, 'library.dll'), path.join(native, 'binding.node')]) fs.writeFileSync(file, 'inventory-only fixture; not signed code')
    assert.equal(windowsCodeFiles(directory).length, 3)
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

test('VM operations demand explicit machine acknowledgement and never touch LocalMachine trust', () => {
  const source = fs.readFileSync('scripts/signing-lab.ps1', 'utf8')
  assert.match(source, /Get-CimInstance -ClassName Win32_ComputerSystem/)
  assert.match(source, /AcknowledgeDisposableVm -cne \$env:COMPUTERNAME/)
  assert.match(source, /Cert:\\CurrentUser\\Root/)
  assert.ok(!source.includes('Cert:\\LocalMachine'))
  assert.match(source, /ZeroFreeBSTR/)
  assert.match(source, /-DeleteKey/)
  assert.match(source, /function Read-SigningPassword/)
  assert.match(source, /\$character -lt 33 -or \$character -gt 126 -or \$character -in @\(34, 39, 92\)/)
  assert.ok(source.indexOf("Read-SigningPassword 'New temporary") < source.indexOf('New-SelfSignedCertificate'))
  assert.equal((source.match(/\$password = Read-SigningPassword/g) || []).length, 2)
  const state = fixture()
  const credentials = { CSC_LINK: state.pfxPath, WIN_CSC_LINK: state.pfxPath, CSC_KEY_PASSWORD: 'Synthetic-Only-Value', WIN_CSC_KEY_PASSWORD: 'Synthetic-Only-Value' }
  assert.doesNotThrow(() => validateLabCredentials(state, credentials))
  for (const invalid of ['Synthetic secret', '"Synthetic"tail', "'Synthetic'tail", '\\\\Mac\\Host\\Synthetic', 'Synthetic\nvalue', 'Syntheticévalue']) {
    for (const key of ['CSC_KEY_PASSWORD', 'WIN_CSC_KEY_PASSWORD']) assert.throws(() => validateLabCredentials(state, { ...credentials, [key]: invalid }), error => {
      assert.match(error.message, /printable ASCII/)
      assert.ok(!error.message.includes(invalid))
      return true
    })
  }
  assert.throws(() => validateLabCredentials(state, { ...credentials, WIN_CSC_KEY_PASSWORD: 'Different' }), /must match/)
})

test('lab server exposes fixed scenarios and rejects incomplete manifests and escaped releases', () => {
  assert.deepEqual([...scenarios], ['good', 'equal', 'older', 'missing', 'malformed', 'corrupt', 'interrupted', 'slow'])
  const root = fs.mkdtempSync(path.join(testTempRoot(), 'portscope-lab-test-'))
  try {
    const directory = path.join(root, 'release', 'signing-lab', 'run-test')
    fs.mkdirSync(directory, { recursive: true })
    const file = path.join(directory, 'manifest.json')
    fs.writeFileSync(file, JSON.stringify({ kind: 'DEVELOPMENT-SIGNED-VM-ONLY', feed: LAB_FEED, builds: [{ version: '0.1.0' }] }))
    assert.throws(() => validateManifest(file, root), /Both isolated/)
    fs.writeFileSync(file, JSON.stringify({ kind: 'DEVELOPMENT-SIGNED-VM-ONLY', feed: LAB_FEED, builds: [{ version: '0.1.0' }, { version: '0.1.1' }] }))
    assert.equal(validateManifest(file, root).builds.length, 2)
    assert.throws(() => validateReleaseDirectory(root, root), /only isolated/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('fixed lab feed serves real fixture bytes, corruption and metadata failures without changing files', async () => {
  const { createHash } = require('node:crypto')
  const yaml = require('js-yaml')
  const root = fs.mkdtempSync(path.join(testTempRoot(), 'portscope-lab-http-'))
  const directory = path.join(root, 'release', 'signing-lab', 'run-test', '0.1.1')
  fs.mkdirSync(directory, { recursive: true })
  const payload = Buffer.from('unit test artifact bytes; not a signed installer')
  const name = 'PortScope-0.1.1-win-x64-setup.exe'
  fs.writeFileSync(path.join(directory, name), payload)
  fs.writeFileSync(path.join(directory, 'latest.yml'), yaml.dump({ version: '0.1.1', files: [{ url: name, size: payload.length, sha512: createHash('sha512').update(payload).digest('base64') }] }))
  const manifest = path.join(path.dirname(directory), 'manifest.json')
  fs.writeFileSync(manifest, JSON.stringify({ kind: 'DEVELOPMENT-SIGNED-VM-ONLY', feed: LAB_FEED, builds: [{ version: '0.1.0' }, { version: '0.1.1', output: directory }] }))
  try {
    for (const scenario of ['good', 'corrupt', 'missing']) {
      const server = await startLabServer(manifest, scenario, undefined, root)
      try {
        const metadata = await fetch(`${server.feed}latest.yml`)
        assert.equal(metadata.status, scenario === 'missing' ? 404 : 200)
        await metadata.text()
        if (scenario !== 'missing') {
          const received = Buffer.from(await (await fetch(`${server.feed}${name}`)).arrayBuffer())
          assert.equal(received.length, payload.length)
          if (scenario === 'good') assert.deepEqual(received, payload)
          else assert.notDeepEqual(received, payload)
        }
        const unlisted = await fetch(`${server.feed}unlisted.exe`)
        assert.equal(unlisted.status, 404)
        await unlisted.text()
        assert.ok(server.requests.length >= 2)
      } finally { await server.close() }
    }
    assert.deepEqual(fs.readFileSync(path.join(directory, name)), payload)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
