const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { testTempRoot } = require('./scripts/test-temp.cjs')
const { X509Certificate, createHash } = require('node:crypto')
const { rootCertificates } = require('node:tls')
const { verifyWindowsFiles, validateWindowsEvidence, verifyMacApplication, verifyMacDmg } = require('./scripts/verify-signatures.cjs')

// Public CA bytes are only a parser fixture. Mock runner evidence is explicitly
// synthetic and cannot establish an actual code signature. No test keys exist.
const certificate = new X509Certificate(rootCertificates[0])
const policy = { publisher: certificate.toLegacyObject().subject.CN, certificateSha256: createHash('sha256').update(certificate.raw).digest('hex'), requireTimestamp: true }
const sha256 = data => createHash('sha256').update(data).digest('hex')
const der = (tag, body) => Buffer.concat([Buffer.from([tag, body.length]), body])
// Minimal RFC3161 TSTInfo structure for exercising the bounded imprint parser;
// real Windows trust and complete timestamp semantics come from WinVerifyTrust.
const timestampInfo = der(0x30, Buffer.concat([
  der(0x02, Buffer.from([1])), der(0x06, Buffer.from([42, 3, 4])),
  der(0x30, Buffer.concat([der(0x30, der(0x06, Buffer.from('608648016503040201', 'hex'))), der(0x04, Buffer.alloc(32))])),
  der(0x02, Buffer.from([1])), der(0x18, Buffer.from('20261218000000Z'))
])).toString('base64')
function evidence(file, data = 'mock executable') {
  return {
    path: file, status: 'Valid', signatureType: 'Authenticode', certificateDer: certificate.raw.toString('base64'),
    ekus: ['1.3.6.1.5.5.7.3.3'], digestAlgorithms: ['2.16.840.1.101.3.4.2.1'], signerCertificateMatches: true,
    timestampTrusted: true, timestampSignerCertificateMatches: true, timestampDigestAlgorithms: ['2.16.840.1.101.3.4.2.1'], timestampInfo: [timestampInfo], fileSha256: sha256(data)
  }
}
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(testTempRoot(), 'portscope-signature-test-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const file = path.join(directory, "installer ';literal'.exe")
  await fs.writeFile(file, 'mock executable')
  return { directory, file }
}

test('Windows verifier requires trusted embedded signatures, correct publisher, code-signing EKU and SHA256 timestamp', () => {
  const good = evidence('fixture.exe')
  const result = validateWindowsEvidence(good, policy)
  assert.equal(result.publisher, policy.publisher)
  assert.equal(result.certificateSha256, policy.certificateSha256)
  assert.equal(result.timestampVerified, true)
  for (const patch of [
    { status: 'NotSigned' }, { status: 'HashMismatch' }, { status: 'NotTrusted' }, { status: 'UnknownError' },
    { signatureType: 'Catalog' }, { ekus: [] }, { ekus: ['1.3.6.1.5.5.7.3.1'] },
    { signerCertificateMatches: false }, { digestAlgorithms: ['1.3.14.3.2.26'] }, { digestAlgorithms: [] },
    { timestampTrusted: false }, { timestampSignerCertificateMatches: false }, { timestampDigestAlgorithms: ['1.3.14.3.2.26'] },
    { timestampInfo: [] }, { timestampInfo: ['not DER'] }, { timestampInfo: [Buffer.from('30800000', 'hex').toString('base64')] },
    { timestampInfo: [Buffer.from(timestampInfo, 'base64').subarray(0, 8).toString('base64')] },
    { timestampInfo: [Buffer.from(Buffer.from(timestampInfo, 'base64').toString('hex').replace('608648016503040201', '608648016503040202'), 'hex').toString('base64')] },
    { certificateDer: 'invalid' }, { fileSha256: 'invalid' }
  ]) assert.throws(() => validateWindowsEvidence({ ...good, ...patch }, policy))
  assert.throws(() => validateWindowsEvidence(good, { ...policy, publisher: `${policy.publisher} unexpected` }), /publisher/)
  assert.throws(() => validateWindowsEvidence(good, { ...policy, certificateSha256: '00'.repeat(32) }), /pin/)
  assert.throws(() => validateWindowsEvidence(good, { ...policy, subject: 'CN=Unexpected' }), /subject/)
  assert.equal(validateWindowsEvidence(good, { ...policy, subject: certificate.subject }).status, 'Valid')
  assert.equal(validateWindowsEvidence({ ...good, timestampDigestAlgorithms: ['2.16.840.1.101.3.4.2.2'] }, policy).status, 'Valid')
})

test('development timestamp exemption never exempts trusted publisher verification', () => {
  const noTimestamp = { ...evidence('fixture.exe'), timestampTrusted: false, timestampDigestAlgorithms: [] }
  assert.throws(() => validateWindowsEvidence(noTimestamp, policy), /timestamp/)
  assert.equal(validateWindowsEvidence(noTimestamp, { ...policy, requireTimestamp: false }).timestampVerified, false)
  assert.throws(() => validateWindowsEvidence({ ...noTimestamp, status: 'NotTrusted' }, { ...policy, requireTimestamp: false }), /trusted/)
})

test('Windows artifact verification uses fixed script arguments and detects file replacement', async t => {
  const { file } = await fixture(t)
  const calls = []
  const runner = async (command, args) => { calls.push({ command, args }); return { stdout: JSON.stringify(evidence(file)) } }
  const [result] = await verifyWindowsFiles([file], policy, { platform: 'win32', run: runner })
  assert.equal(result.fileSha256, sha256('mock executable'))
  assert.match(calls[0].command, /System32\\WindowsPowerShell\\v1.0\\powershell.exe$/)
  assert.equal(calls[0].args.includes('-Command'), false)
  assert.equal(calls[0].args[calls[0].args.indexOf('-ExecutionPolicy') + 1], 'RemoteSigned')
  assert.equal(calls[0].args.includes('Bypass'), false)
  assert.equal(calls[0].args.at(-1), file)
  assert.equal(calls[0].args.at(-2), '-ArtifactPath')
  if (process.platform === 'win32') {
    const alternateCase = file.toUpperCase()
    const [sameFile] = await verifyWindowsFiles([alternateCase], policy, { platform: 'win32', run: async () => ({ stdout: JSON.stringify(evidence(alternateCase)) }) })
    assert.equal(sameFile.fileSha256, result.fileSha256)
  }
  await assert.rejects(verifyWindowsFiles([file], policy, { platform: 'win32', run: async () => {
    await fs.writeFile(file, 'replaced during verification')
    return { stdout: JSON.stringify(evidence(file)) }
  } }), /changed during/)
})

test('Windows verification fails closed on absent tooling, malformed evidence and invalid files', async t => {
  const { file, directory } = await fixture(t)
  const options = { platform: 'win32', run: async () => ({ stdout: JSON.stringify(evidence(file)) }) }
  await assert.rejects(verifyWindowsFiles([file], {}, options), /common name/)
  await assert.rejects(verifyWindowsFiles([file], { ...policy, certificateSha256: 'bad' }, options), /SHA-256/)
  await assert.rejects(verifyWindowsFiles([file], { ...policy, requireTimestamp: 'false' }, options), /boolean/)
  await assert.rejects(verifyWindowsFiles([], policy, options), /nonempty/)
  await assert.rejects(verifyWindowsFiles([file, file], policy, options), /unique/)
  await assert.rejects(verifyWindowsFiles(['relative.exe'], policy, options), /absolute/)
  await assert.rejects(verifyWindowsFiles([directory], policy, options), /regular/)
  await assert.rejects(verifyWindowsFiles([path.join(directory, 'missing.exe')], policy, options), /ENOENT/)
  await assert.rejects(verifyWindowsFiles([file], policy, { platform: 'linux' }), /requires Windows/)
  await assert.rejects(verifyWindowsFiles([file], policy, { ...options, run: async () => { throw Error('PowerShell unavailable') } }), /PowerShell unavailable/)
  await assert.rejects(verifyWindowsFiles([file], policy, { ...options, run: async () => ({ stdout: '{bad' }) }), /verification failed/)
  await assert.rejects(verifyWindowsFiles([file], policy, { ...options, run: async () => ({ stdout: JSON.stringify({ ...evidence(file), path: `${file}.other` }) }) }), /changed during/)
})

const macDetails = 'Authority=Developer ID Application: Test Publisher (ABCD123456)\nTeamIdentifier=ABCD123456\nCodeDirectory v=20500 size=100 flags=0x10000(runtime) hashes=1+2\nTimestamp=Dec 18, 2026 at 12:00:00\n'
function macRunner(overrides = {}) {
  return async (command, args) => {
    if (command === '/usr/bin/codesign' && args.includes('--entitlements')) return { stdout: overrides.entitlements || '<plist><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>' }
    if (command === '/usr/bin/codesign' && args.includes('--display')) return { stderr: overrides.details ?? macDetails }
    if (command === '/usr/bin/xcrun' && overrides.noStaple) throw Error('No stapled ticket')
    if (command === '/usr/sbin/spctl') return { stderr: overrides.assessment ?? 'accepted\nsource=Notarized Developer ID\n' }
    return { stdout: '' }
  }
}

test('macOS application verification requires Developer ID, correct Team ID, runtime, timestamp and notarization', async t => {
  const { directory } = await fixture(t)
  const app = path.join(directory, 'PortScope.app')
  await fs.mkdir(app)
  const macPolicy = { teamId: 'ABCD123456' }
  const options = { platform: 'darwin', run: macRunner() }
  assert.equal((await verifyMacApplication(app, macPolicy, options)).stapled, true)
  for (const overrides of [
    { details: macDetails.replace('TeamIdentifier=ABCD123456', 'TeamIdentifier=ZZZZ999999') },
    { details: macDetails.replace('Authority=Developer ID Application', 'Authority=Apple Development') },
    { details: macDetails.replace('flags=0x10000(runtime)', 'flags=0x0(none)') },
    { details: macDetails.replace('Timestamp=', 'NoTimestamp=') },
    { details: `${macDetails}Signature=adhoc\n` },
    { entitlements: '<key>com.apple.security.get-task-allow</key><true/>' },
    { entitlements: '<key>com.apple.security.cs.disable-library-validation</key><true/>' },
    { noStaple: true }, { assessment: 'accepted\nsource=Developer ID\n' }
  ]) await assert.rejects(verifyMacApplication(app, macPolicy, { platform: 'darwin', run: macRunner(overrides) }))
  await assert.rejects(verifyMacApplication(app, macPolicy, { platform: 'win32' }), /requires macOS/)
})

test('macOS DMG verification requires notarized expected publisher and does not sign or staple', async t => {
  const { directory } = await fixture(t)
  const dmg = path.join(directory, 'PortScope.dmg')
  await fs.writeFile(dmg, 'mock disk image')
  const calls = []
  const runner = macRunner()
  const result = await verifyMacDmg(dmg, { teamId: 'ABCD123456' }, { platform: 'darwin', run: async (command, args) => {
    calls.push({ command, args })
    return runner(command, args)
  } })
  assert.equal(result.fileSha256, sha256('mock disk image'))
  assert.ok(calls.some(call => call.command === '/usr/sbin/spctl' && call.args.includes('context:primary-signature')))
  assert.ok(calls.every(call => !call.args.includes('--sign') && !call.args.includes('staple')))
  await assert.rejects(verifyMacDmg(dmg, { teamId: 'ABCD123456' }, { platform: 'darwin', run: macRunner({ noStaple: true }) }), /stapled/)
})

test('trusted temporary aliases create canonical fixtures without allowing linked artifact paths', async t => {
  const os = require('node:os')
  const { notarizeDmgArtifact } = require('./scripts/notarize-dmg.cjs')
  const { validateLabUpdateConfig } = require('./scripts/signing-lab-build.cjs')
  const { LAB_FEED } = require('./scripts/signing-lab.cjs')
  const { directory: root } = await fixture(t)
  const target = path.join(root, 'actual temporary directory')
  const alias = path.join(root, 'temporary-alias')
  await fs.mkdir(target)
  // Directory junctions work without symlink privileges on Windows. On macOS
  // this mirrors /var -> /private/var. Both must normalize at the fixture root,
  // never at the production artifact-validation boundary.
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await fs.symlink(target, alias, linkType)
  assert.notEqual(alias, await fs.realpath(alias))
  t.mock.method(os, 'tmpdir', () => alias)
  const { directory, file } = await fixture(t)
  assert.equal(path.dirname(directory), target)
  assert.equal(directory, await fs.realpath(directory))

  const app = path.join(directory, 'PortScope.app')
  const dmg = path.join(directory, 'PortScope.dmg')
  const config = path.join(directory, 'app-update.yml')
  await fs.mkdir(app)
  await fs.writeFile(dmg, 'mock disk image')
  await fs.writeFile(config, JSON.stringify({ provider: 'generic', url: LAB_FEED, channel: 'latest', publisherName: [policy.publisher] }))
  const windows = { platform: 'win32', run: async () => ({ stdout: JSON.stringify(evidence(file)) }) }
  const mac = { platform: 'darwin', run: macRunner() }
  const macPolicy = { teamId: 'ABCD123456' }
  const dmgEvent = actual => ({ file: actual, target: { name: 'dmg', outDir: path.dirname(actual) }, packager: {} })
  let notarized = 0
  const hook = { platform: 'darwin', env: { APPLE_ID: 'test@example.invalid', APPLE_APP_SPECIFIC_PASSWORD: 'test-only', APPLE_TEAM_ID: macPolicy.teamId },
    notarize: async () => { notarized++ }, createBlockmap: async () => ({ sha512: 'mock-final-hash', size: 15 }) }
  assert.equal((await verifyWindowsFiles([file], policy, windows)).length, 1)
  assert.equal((await verifyMacApplication(app, macPolicy, mac)).stapled, true)
  assert.equal((await verifyMacDmg(dmg, macPolicy, mac)).stapled, true)
  assert.equal(validateLabUpdateConfig(config, policy).publisherName[0], policy.publisher)
  await notarizeDmgArtifact(dmgEvent(dmg), hook)
  assert.equal(notarized, 1)

  // The exact same fixtures supplied through the alias remain invalid.
  // Also introduce a new linked parent AFTER canonical fixture creation.
  const linkedParent = path.join(root, 'linked-artifacts')
  await fs.symlink(directory, linkedParent, linkType)
  const unexpectedRunner = async () => { assert.fail('Linked artifacts must be rejected before any verification tool executes') }
  for (const linkedDirectory of [path.join(alias, path.basename(directory)), linkedParent]) {
    await assert.rejects(verifyWindowsFiles([path.join(linkedDirectory, path.basename(file))], policy, { ...windows, run: unexpectedRunner }), /link or junction/)
    await assert.rejects(verifyMacDmg(path.join(linkedDirectory, 'PortScope.dmg'), macPolicy, { ...mac, run: unexpectedRunner }), /link or junction/)
    await assert.rejects(verifyMacApplication(path.join(linkedDirectory, 'PortScope.app'), macPolicy, { ...mac, run: unexpectedRunner }), /linked parents/)
    assert.throws(() => validateLabUpdateConfig(path.join(linkedDirectory, 'app-update.yml'), policy), /regular file/)
    await assert.rejects(notarizeDmgArtifact(dmgEvent(path.join(linkedDirectory, 'PortScope.dmg')), { ...hook, notarize: unexpectedRunner }), /linked parents/)
  }
  const linkedApp = path.join(root, 'Linked.app')
  await fs.symlink(app, linkedApp, linkType)
  await assert.rejects(verifyMacApplication(linkedApp, macPolicy, { ...mac, run: unexpectedRunner }), /real directory/)
  assert.equal(notarized, 1)
})
