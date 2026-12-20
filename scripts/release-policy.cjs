const fs = require('node:fs')
const path = require('node:path')

function required(env, key) {
  const value = env[key]
  if (typeof value !== 'string' || !value.trim()) throw Error(`Signed release prerequisite missing: ${key}`)
  return value.trim()
}

function validateSigningPassword(value, name = 'PFX password') {
  if (typeof value !== 'string' || value.length === 0) throw Error(`Signed release prerequisite missing: ${name}`)
  // Installed builder-util masks a string made by joining argv. Whitespace or
  // quotes can split its masking match, and a backslash-prefixed special case
  // leaves some /p values visible. Reject these BEFORE loading the signing tool;
  // never echo the supplied value or silently trim/change a PFX password.
  if (!/^[\x21-\x7E]+$/.test(value) || /["'\\]/.test(value)) throw Error(`${name} must use printable ASCII without whitespace, quotes or backslashes; this prevents credential exposure in installed signing-tool diagnostics`)
  return value
}

function externalSecretFile(file, project, extensions, io = fs) {
  if (!path.isAbsolute(file)) throw Error('Signing credentials must use an absolute temporary file path outside the repository')
  const stat = io.lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Signing credential must be a regular file, not a link')
  const actual = io.realpathSync(file)
  const relative = path.relative(io.realpathSync(project), actual)
  if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) throw Error('Signing credentials must not be stored inside the repository')
  if (!extensions.includes(path.extname(actual).toLowerCase())) throw Error('Unexpected signing credential file format')
  return actual
}

function nativePrebuildExclusions(platform, arch) {
  const base = '!node_modules/@serialport/bindings-cpp/prebuilds/'
  if (platform === 'win32' && arch === 'x64') return [`${base}{android-*,linux-*,darwin-*,win32-ia32,win32-arm64}/**/*`]
  if (platform === 'darwin' && ['x64', 'arm64'].includes(arch)) return [`${base}{android-*,linux-*,win32-*}/**/*`]
  throw Error('Unsupported signed native prebuild target')
}

function productionPolicy(platform, arch, env = process.env, project = path.resolve(__dirname, '..'), io = fs) {
  if (!['win32', 'darwin'].includes(platform)) throw Error('Production signing is prepared only for Windows and macOS; Linux authenticity policy remains external')
  if (!(platform === 'win32' ? ['x64'] : ['x64', 'arm64']).includes(arch)) throw Error('Unsupported signed release architecture')
  // Lab state is never consumed by a production release, even if injected accidentally.
  if (Object.keys(env).some(key => /^PORTSCOPE_(?:SIGNING_LAB|LAB)_/.test(key) && env[key])) throw Error('Remove development signing-lab settings before a production build')
  if (platform === 'win32') {
    const publisher = required(env, 'PORTSCOPE_WIN_PUBLISHER')
    if (/[\r\n\0]/.test(publisher) || /PortScope.*(?:Lab|Test|Development)/i.test(publisher)) throw Error('A legitimate production publisher identity is required')
    const certificateSha256 = required(env, 'PORTSCOPE_WIN_CERT_SHA256').toUpperCase()
    if (!/^[A-F0-9]{64}$/.test(certificateSha256)) throw Error('PORTSCOPE_WIN_CERT_SHA256 must be the approved leaf certificate SHA-256 fingerprint')
    const store = env.PORTSCOPE_WIN_CERT_SHA1
    const links = ['CSC_LINK', 'WIN_CSC_LINK'].filter(key => env[key])
    if (store && links.length) throw Error('Select one Windows credential source: store certificate or PFX')
    if (links.length > 1) throw Error('Set only one of CSC_LINK or WIN_CSC_LINK')
    const signtoolOptions = { publisherName: [publisher], signingHashAlgorithms: ['sha256'], rfc3161TimeStampServer: 'https://timestamp.digicert.com' }
    if (store) {
      if (!/^[A-Fa-f0-9]{40}$/.test(store)) throw Error('PORTSCOPE_WIN_CERT_SHA1 must identify an installed signing certificate')
      signtoolOptions.certificateSha1 = store.toUpperCase()
    } else {
      if (!links.length) throw Error('Signed release requires CSC_LINK/WIN_CSC_LINK and its password, or PORTSCOPE_WIN_CERT_SHA1 for a provisioned signing provider')
      externalSecretFile(env[links[0]], project, ['.pfx', '.p12'], io)
      const passwordKey = links[0] === 'WIN_CSC_LINK' ? 'WIN_CSC_KEY_PASSWORD' : 'CSC_KEY_PASSWORD'
      const password = validateSigningPassword(env[passwordKey], passwordKey)
      // Builder prefers WIN_CSC_KEY_PASSWORD even when CSC_LINK is the chosen
      // file. Reject a stale override instead of validating an unused password.
      for (const key of ['CSC_KEY_PASSWORD', 'WIN_CSC_KEY_PASSWORD']) {
        if (env[key] !== undefined && validateSigningPassword(env[key], key) !== password) throw Error('Windows signing password variables must match when both are supplied')
      }
    }
    return { platform, arch, verifier: { publisher, certificateSha256, requireTimestamp: true }, config: { forceCodeSigning: true, win: { verifyUpdateCodeSignature: true, signExts: ['.dll', '.node'], files: nativePrebuildExclusions(platform, arch), signtoolOptions } } }
  }
  const teamId = required(env, 'PORTSCOPE_APPLE_TEAM_ID')
  const identity = required(env, 'PORTSCOPE_APPLE_IDENTITY')
  if (!/^[A-Z0-9]{10}$/.test(teamId) || !identity.startsWith('Developer ID Application: ') || !identity.endsWith(` (${teamId})`)) throw Error('Developer ID Application identity must match the approved Apple Team ID')
  if (env.CSC_LINK) {
    externalSecretFile(env.CSC_LINK, project, ['.pfx', '.p12'], io)
    validateSigningPassword(env.CSC_KEY_PASSWORD, 'CSC_KEY_PASSWORD')
  }
  const api = ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']
  const appleId = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']
  const hasApi = api.some(key => env[key])
  if (hasApi && appleId.some(key => env[key])) throw Error('Select one Apple notarization credential method')
  if (hasApi) {
    api.forEach(key => required(env, key))
    externalSecretFile(env.APPLE_API_KEY, project, ['.p8'], io)
  } else {
    appleId.forEach(key => required(env, key))
    if (env.APPLE_TEAM_ID !== teamId) throw Error('Notarization Team ID must match the signing identity')
  }
  return {
    platform, arch, verifier: { teamId, requireNotarization: true },
    config: {
      forceCodeSigning: true,
      mac: { identity: identity.slice('Developer ID Application: '.length), hardenedRuntime: true, notarize: true, strictVerify: true, preAutoEntitlements: false, files: nativePrebuildExclusions(platform, arch),
        entitlements: 'build/entitlements.mac.plist', entitlementsInherit: 'build/entitlements.mac.inherit.plist' },
      dmg: { sign: true },
    },
  }
}

module.exports = { productionPolicy, externalSecretFile, nativePrebuildExclusions, validateSigningPassword }
