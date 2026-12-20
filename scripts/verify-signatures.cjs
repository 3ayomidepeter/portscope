'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash, X509Certificate } = require('node:crypto')
const { createReadStream } = require('node:fs')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')

const execute = promisify(execFile)
const CODE_SIGNING = '1.3.6.1.5.5.7.3.3'
const SHA256 = '2.16.840.1.101.3.4.2.1'
const STRONG_DIGESTS = [SHA256, '2.16.840.1.101.3.4.2.2', '2.16.840.1.101.3.4.2.3']

async function run(command, args) {
  return execute(command, args, { shell: false, windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024, encoding: 'utf8' })
}

async function regularFile(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw Error('Signature verification requires absolute artifact paths')
  const stat = await fs.lstat(file)
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error(`Not a regular artifact: ${file}`)
  const canonical = path.resolve(await fs.realpath(file))
  const supplied = path.resolve(file)
  const samePath = process.platform === 'win32' ? canonical.toLowerCase() === supplied.toLowerCase() : canonical === supplied
  if (!samePath) throw Error(`Artifact path contains a link or junction: ${file}`)
  return stat
}

async function sha256(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

function windowsPolicy(policy) {
  if (!policy || typeof policy.publisher !== 'string' || !policy.publisher.trim() || policy.publisher !== policy.publisher.trim() || /[\r\n\0]/.test(policy.publisher)) throw Error('An exact expected certificate common name is required')
  if (policy.certificateSha256 !== undefined && !/^[a-f\d]{64}$/i.test(policy.certificateSha256)) throw Error('Expected certificate SHA-256 must contain exactly 64 hexadecimal digits')
  if (policy.subject !== undefined && (typeof policy.subject !== 'string' || !policy.subject)) throw Error('Expected certificate subject must be a nonempty string')
  if (policy.requireTimestamp !== undefined && typeof policy.requireTimestamp !== 'boolean') throw Error('requireTimestamp must be boolean')
  return { ...policy, requireTimestamp: policy.requireTimestamp !== false }
}

function hasSha256TimestampImprint(encoded) {
  // RFC 3161 TSTInfo contains the digest requested by signtool /td. The CMS
  // SignerInfo digest describes the TSA's own signature and is a different
  // algorithm. Only a small, bounded DER prefix is needed to distinguish them.
  if (typeof encoded !== 'string' || encoded.length > 65536 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false
  const buffer = Buffer.from(encoded, 'base64')
  function element(at, end, tag) {
    if (at + 2 > end || buffer[at] !== tag) throw Error('Invalid timestamp DER')
    let length = buffer[at + 1], start = at + 2
    if (length & 0x80) {
      const count = length & 0x7f
      if (count < 1 || count > 4 || start + count > end || buffer[start] === 0) throw Error('Invalid timestamp DER length')
      length = 0
      for (let i = 0; i < count; i++) length = length * 256 + buffer[start++]
      if (length < 128) throw Error('Noncanonical timestamp DER length')
    }
    if (start + length > end) throw Error('Truncated timestamp DER')
    return { start, end: start + length }
  }
  try {
    const info = element(0, buffer.length, 0x30)
    if (info.end !== buffer.length) return false
    const version = element(info.start, info.end, 0x02)
    if (version.end - version.start !== 1 || buffer[version.start] !== 1) return false
    const policy = element(version.end, info.end, 0x06)
    const imprint = element(policy.end, info.end, 0x30)
    const algorithm = element(imprint.start, imprint.end, 0x30)
    const oid = element(algorithm.start, algorithm.end, 0x06)
    if (buffer.subarray(oid.start, oid.end).toString('hex') !== '608648016503040201') return false
    if (oid.end !== algorithm.end && !buffer.subarray(oid.end, algorithm.end).equals(Buffer.from([0x05, 0x00]))) return false
    const digest = element(algorithm.end, imprint.end, 0x04)
    return digest.end === imprint.end && digest.end - digest.start === 32
  } catch { return false }
}

function validateWindowsEvidence(evidence, policy) {
  const expected = windowsPolicy(policy)
  if (!evidence || evidence.status !== 'Valid' || evidence.signatureType !== 'Authenticode') throw Error(`A trusted embedded Authenticode signature is required (observed ${evidence?.status || 'no status'})`)
  let certificate
  try { certificate = new X509Certificate(Buffer.from(evidence.certificateDer, 'base64')) } catch { throw Error('Signature verifier returned an invalid signing certificate') }
  // Node parses the ASN.1 distinguished name; splitting strings on commas would
  // misinterpret quoted/escaped commas or accept a name from a different field.
  const commonName = certificate.toLegacyObject().subject.CN
  if (typeof commonName !== 'string' || commonName !== expected.publisher) throw Error('Signing publisher does not match the expected certificate common name')
  if (expected.subject && certificate.subject !== expected.subject) throw Error('Signing certificate subject does not match the approved full subject')
  const certificateSha256 = createHash('sha256').update(certificate.raw).digest('hex')
  if (expected.certificateSha256 && certificateSha256 !== expected.certificateSha256.toLowerCase()) throw Error('Signing certificate does not match the approved SHA-256 pin')
  if (!Array.isArray(evidence.ekus) || !evidence.ekus.includes(CODE_SIGNING)) throw Error('The signing certificate must explicitly permit code signing')
  if (!Array.isArray(evidence.digestAlgorithms) || evidence.digestAlgorithms.length !== 1 || evidence.digestAlgorithms[0] !== SHA256) throw Error('Exactly one SHA-256 Authenticode signer is required')
  if (evidence.signerCertificateMatches !== true) throw Error('Embedded signature certificate differs from the certificate Windows verified')
  const timestampVerified = evidence.timestampTrusted === true && evidence.timestampSignerCertificateMatches === true && Array.isArray(evidence.timestampDigestAlgorithms) && evidence.timestampDigestAlgorithms.length === 1 && STRONG_DIGESTS.includes(evidence.timestampDigestAlgorithms[0]) && Array.isArray(evidence.timestampInfo) && evidence.timestampInfo.length === 1 && hasSha256TimestampImprint(evidence.timestampInfo[0])
  if (expected.requireTimestamp && !timestampVerified) throw Error('A trusted RFC 3161 SHA-256 timestamp is required')
  if (!/^[a-f\d]{64}$/i.test(evidence.fileSha256 || '')) throw Error('Signature verifier did not return the artifact SHA-256')
  return { status: 'Valid', publisher: commonName, subject: certificate.subject, certificateSha256, timestampVerified, digest: 'SHA256', fileSha256: evidence.fileSha256.toLowerCase() }
}

async function verifyWindowsFiles(files, policy, dependencies = {}) {
  windowsPolicy(policy)
  if ((dependencies.platform || process.platform) !== 'win32') throw Error('Windows Authenticode verification requires Windows')
  if (!Array.isArray(files) || files.length === 0 || files.length > 2048 || new Set(files).size !== files.length) throw Error('Supply a nonempty, unique list of Windows artifacts')
  const runner = dependencies.run || run
  const systemRoot = process.env.SystemRoot || 'C:\\Windows'
  const powershell = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = path.join(__dirname, 'verify-windows-signature.ps1')
  await regularFile(script)
  const results = []
  for (const file of files) {
    await regularFile(file)
    if (!/\.(exe|dll|node)$/i.test(file)) throw Error(`Unsupported Authenticode artifact extension: ${file}`)
    const before = await sha256(file)
    let evidence
    try {
      // Process-only execution policy permits this bundled local helper. It
      // neither changes a trust store nor persists policy, and Group Policy
      // takes precedence. Any blocked script/tooling still fails closed.
      const result = await runner(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', script, '-ArtifactPath', file])
      evidence = JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim())
    } catch (error) {
      throw Error(`Authenticode verification failed for ${path.basename(file)}: ${error.message}`, { cause: error })
    }
    let verified
    try { verified = validateWindowsEvidence(evidence, policy) } catch (error) { throw Error(`${path.basename(file)}: ${error.message}`, { cause: error }) }
    await regularFile(file)
    if (evidence.path !== file || verified.fileSha256 !== before || await sha256(file) !== before) throw Error(`Artifact changed during signature verification: ${file}`)
    results.push({ path: file, ...verified })
  }
  return results
}

async function verifyMacApplication(app, policy, dependencies = {}) {
  if ((dependencies.platform || process.platform) !== 'darwin') throw Error('macOS signature verification requires macOS')
  if (!policy || !/^[A-Z\d]{10}$/.test(policy.teamId || '')) throw Error('An explicit ten-character Apple Team ID is required')
  if (!path.isAbsolute(app) || !app.endsWith('.app')) throw Error('Supply an absolute .app bundle path')
  const stat = await fs.lstat(app)
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.resolve(await fs.realpath(app)) !== path.resolve(app)) throw Error('Application bundle must be a real directory without linked parents')
  const runner = dependencies.run || run
  // Verification only: no signing, stapling or trust changes are performed here.
  await runner('/usr/bin/codesign', ['--verify', '--deep', '--strict', '--verbose=2', app])
  const details = await runner('/usr/bin/codesign', ['--display', '--verbose=4', app])
  const text = `${details.stdout || ''}\n${details.stderr || ''}`
  if (!new RegExp(`^TeamIdentifier=${policy.teamId}$`, 'm').test(text)) throw Error('macOS signing Team ID does not match')
  if (!new RegExp(`^Authority=Developer ID Application: .+ \\(${policy.teamId}\\)$`, 'm').test(text)) throw Error('A Developer ID Application identity from the expected team is required')
  if (/^Signature=adhoc$/m.test(text) || !/^CodeDirectory .*flags=0x[\da-f]+\([^\r\n]*\bruntime\b[^\r\n]*\)/im.test(text)) throw Error('A signed hardened-runtime application is required')
  if (!/^Timestamp=.+/m.test(text)) throw Error('The macOS signature requires a secure timestamp')
  const entitlements = await runner('/usr/bin/codesign', ['--display', '--entitlements', ':-', app])
  if (/<key>com\.apple\.security\.(get-task-allow|cs\.disable-library-validation|cs\.allow-dyld-environment-variables)<\/key>\s*<true\s*\/>/.test(`${entitlements.stdout || ''}\n${entitlements.stderr || ''}`)) throw Error('Forbidden development or broad code-loading entitlement')
  await runner('/usr/bin/xcrun', ['stapler', 'validate', app])
  const assessment = await runner('/usr/sbin/spctl', ['--assess', '--type', 'execute', '--verbose=4', app])
  if (!/^source=Notarized Developer ID$/m.test(`${assessment.stdout || ''}\n${assessment.stderr || ''}`)) throw Error('Gatekeeper did not confirm notarized Developer ID distribution')
  return { path: app, teamId: policy.teamId, developerId: true, hardenedRuntime: true, stapled: true, gatekeeperAccepted: true }
}

async function verifyMacDmg(file, policy, dependencies = {}) {
  if ((dependencies.platform || process.platform) !== 'darwin') throw Error('macOS signature verification requires macOS')
  if (!policy || !/^[A-Z\d]{10}$/.test(policy.teamId || '')) throw Error('An explicit ten-character Apple Team ID is required')
  await regularFile(file)
  if (!file.endsWith('.dmg')) throw Error('Supply a .dmg distribution path')
  const before = await sha256(file)
  const runner = dependencies.run || run
  await runner('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', file])
  const details = await runner('/usr/bin/codesign', ['--display', '--verbose=4', file])
  const text = `${details.stdout || ''}\n${details.stderr || ''}`
  if (!new RegExp(`^TeamIdentifier=${policy.teamId}$`, 'm').test(text) || !new RegExp(`^Authority=Developer ID Application: .+ \\(${policy.teamId}\\)$`, 'm').test(text) || !/^Timestamp=.+/m.test(text)) throw Error('DMG requires the expected Developer ID Application identity and secure timestamp')
  await runner('/usr/bin/xcrun', ['stapler', 'validate', file])
  const assessment = await runner('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '--verbose=4', file])
  if (!/^source=Notarized Developer ID$/m.test(`${assessment.stdout || ''}\n${assessment.stderr || ''}`)) throw Error('Gatekeeper did not confirm notarized Developer ID disk image')
  await regularFile(file)
  if (await sha256(file) !== before) throw Error('DMG changed during signature verification')
  return { path: file, teamId: policy.teamId, developerId: true, stapled: true, gatekeeperAccepted: true, fileSha256: before }
}

module.exports = { verifyWindowsFiles, validateWindowsEvidence, verifyMacApplication, verifyMacDmg, windowsPolicy }

if (require.main === module) {
  const [platform, policyFile, ...artifacts] = process.argv.slice(2)
  Promise.resolve().then(async () => {
    if (!['win32', 'darwin'].includes(platform) || !policyFile || artifacts.length === 0) throw Error('Usage: node scripts/verify-signatures.cjs <win32|darwin> <public-policy.json> <absolute-artifact-path> [...]')
    const policy = JSON.parse(await fs.readFile(policyFile, 'utf8'))
    const result = platform === 'win32' ? await verifyWindowsFiles(artifacts, policy) : []
    if (platform === 'darwin') for (const artifact of artifacts) result.push(await (artifact.endsWith('.dmg') ? verifyMacDmg(artifact, policy) : verifyMacApplication(artifact, policy)))
    console.log(JSON.stringify({ verifiedAt: new Date().toISOString(), platform, artifacts: result }, null, 2))
  }).catch(error => { console.error(error.message); process.exitCode = 1 })
}
