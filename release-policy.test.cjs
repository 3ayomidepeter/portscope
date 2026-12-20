const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { productionPolicy, externalSecretFile, nativePrebuildExclusions, validateSigningPassword } = require('./scripts/release-policy.cjs')
const { assertProductionInput, validatePublisherMetadata, validateWindowsPayloadEvidence, verifyFinalizedWindowsHelper, electronViteCommand } = require('./scripts/release.cjs')
const win = { PORTSCOPE_WIN_PUBLISHER: 'Example Publisher', PORTSCOPE_WIN_CERT_SHA256: 'A'.repeat(64), PORTSCOPE_WIN_CERT_SHA1: 'B'.repeat(40) }
const mac = { PORTSCOPE_APPLE_TEAM_ID: 'ABCDEFGHIJ', PORTSCOPE_APPLE_IDENTITY: 'Developer ID Application: Example Publisher (ABCDEFGHIJ)', APPLE_ID: 'test@example.invalid', APPLE_APP_SPECIFIC_PASSWORD: 'test-only', APPLE_TEAM_ID: 'ABCDEFGHIJ' }

test('signed release policy fails closed for missing credentials and lab contamination', () => {
  assert.throws(() => productionPolicy('win32', 'x64', {}), /prerequisite missing/)
  assert.throws(() => productionPolicy('win32', 'x64', { ...win, PORTSCOPE_WIN_CERT_SHA1: '' }), /requires/)
  assert.throws(() => productionPolicy('win32', 'x64', { ...win, PORTSCOPE_LAB_ROOT: 'test' }), /lab/)
  assert.throws(() => productionPolicy('win32', 'x64', { ...win, PORTSCOPE_WIN_CERT_SHA256: 'x' }), /fingerprint/)
  assert.throws(() => productionPolicy('win32', 'x64', { ...win, PORTSCOPE_WIN_PUBLISHER: 'PortScope Development Only local' }), /legitimate/)
  assert.throws(() => productionPolicy('linux', 'x64', {}), /Linux/)
})

test('signed release overlays validate against installed builder schema and preserve source file allowlist', async () => {
  const { createRequire } = require('node:module')
  const builderRequire = createRequire(require.resolve('electron-builder'))
  const { getConfig, validateConfiguration } = builderRequire('app-builder-lib/out/util/config/config')
  for (const [platform, arch, env, key] of [['win32', 'x64', win, 'win'], ['darwin', 'x64', mac, 'mac'], ['darwin', 'arm64', mac, 'mac']]) {
    const policy = productionPolicy(platform, arch, env)
    const config = await getConfig(__dirname, null, policy.config)
    await validateConfiguration(config, { isEnabled: false })
    assert.ok(config.files.flatMap(item => item.filter || []).includes('out/**/*'))
    assert.ok(config.files.flatMap(item => item.filter || []).includes('package.json'))
    assert.deepEqual(config[key].files.flatMap(item => typeof item === 'string' ? [item] : item.filter || []), nativePrebuildExclusions(platform, arch))
    assert.equal(config.asar, true)
    assert.equal(config.nsis.oneClick, false)
    assert.equal(config.publish.provider, 'github')
  }
  assert.ok(fs.statSync(electronViteCommand()).isFile())
})

test('signed builds retain only matching installed serialport native prebuilds before signing', () => {
  const { createRequire } = require('node:module')
  const builderRequire = createRequire(require.resolve('electron-builder'))
  const matcher = builderRequire('minimatch')
  const matches = matcher.minimatch || matcher
  const directories = fs.readdirSync(path.join(__dirname, 'node_modules/@serialport/bindings-cpp/prebuilds'))
  for (const [platform, arch, expected] of [['win32', 'x64', 'win32-x64'], ['darwin', 'x64', 'darwin-x64+arm64'], ['darwin', 'arm64', 'darwin-x64+arm64']]) {
    const patterns = nativePrebuildExclusions(platform, arch)
    const retained = directories.filter(directory => !patterns.some(pattern => matches(`node_modules/@serialport/bindings-cpp/prebuilds/${directory}/binding.node`, pattern.slice(1))))
    assert.deepEqual(retained, [expected])
  }
  assert.throws(() => nativePrebuildExclusions('linux', 'x64'), /Unsupported/)
})

test('Windows release uses exact identity, forced SHA256 signing, timestamps and upstream verification', () => {
  const policy = productionPolicy('win32', 'x64', win)
  assert.equal(policy.config.forceCodeSigning, true)
  assert.equal(policy.config.win.verifyUpdateCodeSignature, true)
  assert.equal('signDlls' in policy.config.win, false)
  assert.deepEqual(policy.config.win.signExts, ['.dll', '.node'])
  assert.deepEqual(policy.config.win.signtoolOptions.publisherName, ['Example Publisher'])
  assert.deepEqual(policy.config.win.signtoolOptions.signingHashAlgorithms, ['sha256'])
  assert.match(policy.config.win.signtoolOptions.rfc3161TimeStampServer, /^https:/)
  assert.equal(policy.verifier.requireTimestamp, true)
  assert.equal(policy.verifier.certificateSha256, win.PORTSCOPE_WIN_CERT_SHA256)
})

test('PFX injection requires an external regular file and separate password, never config secrets', t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'portscope-policy-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  const project = path.join(temp, 'project'); fs.mkdirSync(project)
  const cert = path.join(temp, 'fixture.pfx'); fs.writeFileSync(cert, 'not a certificate; path-validation fixture only')
  const env = { ...win, PORTSCOPE_WIN_CERT_SHA1: '', CSC_LINK: cert, CSC_KEY_PASSWORD: 'not-real' }
  assert.throws(() => productionPolicy('win32', 'x64', { ...env, CSC_KEY_PASSWORD: '' }, project), /missing/)
  const policy = productionPolicy('win32', 'x64', env, project)
  assert.equal(JSON.stringify(policy).includes('not-real'), false)
  const safe = 'SyntheticOnly-32_chars+/=.!#%&()[]{}~'
  assert.equal(validateSigningPassword(safe), safe)
  for (const unsafe of ['Synthetic only', ' Synthetic', 'Synthetic\tvalue', 'Synthetic\nvalue', 'Synthetic\rvalue', 'Synthetic\0value', 'Synthetic\x7fvalue', 'Syntheticévalue', '"Synthetic"tail', "'Synthetic'tail", '\\\\Mac\\Host\\Synthetic']) {
    for (const [platform, architecture, configuration] of [['win32', 'x64', { ...env, CSC_KEY_PASSWORD: unsafe }], ['darwin', 'arm64', { ...mac, CSC_LINK: cert, CSC_KEY_PASSWORD: unsafe }]]) {
      assert.throws(() => productionPolicy(platform, architecture, configuration, project), error => {
        assert.match(error.message, /printable ASCII/)
        assert.ok(!error.message.includes(unsafe))
        return true
      })
    }
    assert.throws(() => productionPolicy('win32', 'x64', { ...win, PORTSCOPE_WIN_CERT_SHA1: '', WIN_CSC_LINK: cert, WIN_CSC_KEY_PASSWORD: unsafe }, project), /printable ASCII/)
    assert.throws(() => productionPolicy('win32', 'x64', { ...env, WIN_CSC_KEY_PASSWORD: unsafe }, project), /printable ASCII/)
  }
  assert.throws(() => productionPolicy('win32', 'x64', { ...env, WIN_CSC_KEY_PASSWORD: 'Different' }, project), /must match/)
  assert.throws(() => productionPolicy('win32', 'x64', { ...env, WIN_CSC_KEY_PASSWORD: '' }, project), /missing/)
  assert.doesNotThrow(() => productionPolicy('win32', 'x64', { ...env, WIN_CSC_KEY_PASSWORD: env.CSC_KEY_PASSWORD }, project))
  const inside = path.join(project, 'fixture.pfx'); fs.writeFileSync(inside, '')
  assert.throws(() => externalSecretFile(inside, project, ['.pfx']), /inside/)
  assert.throws(() => externalSecretFile('relative.pfx', project, ['.pfx']), /absolute/)
  assert.throws(() => productionPolicy('win32', 'x64', { ...env, WIN_CSC_LINK: cert }, project), /only one/)
})

test('macOS policy requires Developer ID, notarization credentials and minimal hardened entitlements', () => {
  const policy = productionPolicy('darwin', 'arm64', mac)
  assert.equal(policy.config.mac.hardenedRuntime, true)
  assert.equal(policy.config.mac.identity, 'Example Publisher (ABCDEFGHIJ)')
  assert.equal(policy.config.mac.notarize, true)
  assert.equal(policy.config.mac.preAutoEntitlements, false)
  assert.equal(policy.config.forceCodeSigning, true)
  assert.throws(() => productionPolicy('darwin', 'x64', { ...mac, APPLE_ID: '' }), /missing/)
  assert.throws(() => productionPolicy('darwin', 'x64', { ...mac, PORTSCOPE_APPLE_IDENTITY: '-' }), /Developer ID/)
  assert.throws(() => productionPolicy('darwin', 'x64', { ...mac, APPLE_TEAM_ID: 'OTHERTEAM1' }), /match/)
  for (const file of ['build/entitlements.mac.plist', 'build/entitlements.mac.inherit.plist']) {
    const content = fs.readFileSync(file, 'utf8')
    assert.match(content, /com.apple.security.cs.allow-jit/)
    assert.equal((content.match(/<key>/g) || []).length, 1)
    assert.doesNotMatch(content, /get-task-allow|disable-library-validation|allow-unsigned-executable-memory/)
  }
})

test('release validation rejects lab bundles and missing publisher or finalized helper evidence', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'portscope-release-input-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  fs.mkdirSync(path.join(temp, 'out/main'), { recursive: true })
  fs.writeFileSync(path.join(temp, 'package.json'), JSON.stringify({ name: 'portscope' }))
  fs.copyFileSync('electron-builder.yml', path.join(temp, 'electron-builder.yml'))
  fs.writeFileSync(path.join(temp, 'out/main/index.js'), 'ordinary production bundle')
  assert.doesNotThrow(() => assertProductionInput(temp))
  fs.writeFileSync(path.join(temp, 'out/main/index.js'), '__PORTSCOPE_SIGNING_LAB__')
  assert.throws(() => assertProductionInput(temp), /lab code/)
  const metadata = path.join(temp, 'app-update.yml')
  fs.writeFileSync(metadata, 'provider: github\nowner: 3ayomidepeter\nrepo: portscope\npublisherName: [Example Publisher]\n')
  assert.doesNotThrow(() => validatePublisherMetadata(metadata, 'Example Publisher'))
  assert.throws(() => validatePublisherMetadata(metadata, 'Other Publisher'), /publisher/)
  fs.writeFileSync(metadata, 'provider: github\n')
  assert.throws(() => validatePublisherMetadata(metadata, 'Example Publisher'), /publisher/)
  const appOutDir = path.join(temp, 'win-unpacked')
  const verified = { path: path.join(appOutDir, 'PortScope.exe'), status: 'Valid', digest: 'SHA256', timestampVerified: true }
  const helper = { ...verified, path: path.join(appOutDir, 'resources', 'elevate.exe') }
  assert.doesNotThrow(() => validateWindowsPayloadEvidence([verified, helper], appOutDir))
  assert.throws(() => validateWindowsPayloadEvidence([verified], appOutDir), /finalized NSIS elevate/)
  assert.throws(() => validateWindowsPayloadEvidence([], appOutDir), /payload verification/)
  assert.throws(() => validateWindowsPayloadEvidence([{ ...verified, path: path.join(appOutDir, 'Other.exe') }, helper], appOutDir), /payload verification/)
  assert.throws(() => validateWindowsPayloadEvidence([{ ...verified, status: 'NotSigned' }, helper], appOutDir), /payload verification/)
  assert.throws(() => validateWindowsPayloadEvidence([{ ...verified, timestampVerified: false }, helper], appOutDir), /payload verification/)
  assert.throws(() => validateWindowsPayloadEvidence([verified, { ...helper, timestampVerified: false }], appOutDir), /payload verification/)
  const policy = productionPolicy('win32', 'x64', win).verifier
  await assert.rejects(verifyFinalizedWindowsHelper(appOutDir, policy, async () => assert.fail('Missing helper must not reach signature tooling')), /Finalized NSIS elevate.exe is missing/)
  fs.mkdirSync(path.dirname(helper.path), { recursive: true })
  fs.writeFileSync(helper.path, 'inventory-only fixture; not a signed executable')
  assert.deepEqual(await verifyFinalizedWindowsHelper(appOutDir, policy, async (files, actualPolicy) => {
    assert.deepEqual(files, [helper.path])
    assert.equal(actualPolicy, policy)
    return [helper]
  }), [helper])
  await assert.rejects(verifyFinalizedWindowsHelper(appOutDir, policy, async () => { throw Error('Untrusted helper publisher') }), /Untrusted helper publisher/)
})
