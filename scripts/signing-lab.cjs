// Pure configuration helpers. No certificate stores or production settings are changed here.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { nativePrebuildExclusions } = require('./release-policy.cjs')
const LAB_PORT = 43187
const LAB_FEED = `http://127.0.0.1:${LAB_PORT}/good/`
const LAB_ID = 'com.portscope.signinglab'
const LAB_NAME = 'PortScope Signing Lab'
const ACK = 'DISPOSABLE-VM-ONLY'

function validateState(state, { hostname = os.hostname(), now = Date.now() } = {}) {
  if (!state || state.kind !== ACK || state.computerName?.toLowerCase() !== hostname.toLowerCase()) throw Error('Signing lab state must belong to this explicitly acknowledged disposable VM')
  if (!/^[a-f0-9]{32}$/.test(state.id) || !/^[A-Fa-f0-9]{64}$/.test(state.certificateSha256) || !/^[A-Fa-f0-9]{40}$/.test(state.thumbprint)) throw Error('Invalid disposable lab certificate identity')
  if (state.publisher !== `PortScope Development Only ${state.id}` || !Number.isFinite(Date.parse(state.expiresAt)) || Date.parse(state.expiresAt) <= now) throw Error('Expired or invalid development-only publisher')
  if (!path.isAbsolute(state.directory) || !path.isAbsolute(state.pfxPath) || path.dirname(state.pfxPath) !== state.directory || path.basename(state.pfxPath) !== 'development-only.pfx') throw Error('Lab credentials must stay inside their private lab directory')
  return Object.freeze({ ...state })
}

function readState(file) {
  const actual = path.resolve(file)
  if (!fs.lstatSync(actual).isFile() || fs.realpathSync(actual) !== actual) throw Error('Lab state must be a regular file')
  const state = validateState(JSON.parse(fs.readFileSync(actual, 'utf8').replace(/^\uFEFF/, '')))
  if (path.dirname(actual) !== state.directory || path.basename(actual) !== 'lab-state.json') throw Error('Lab state file is outside its recorded directory')
  return state
}

function labConfiguration(state, version, output, bundle) {
  validateState(state)
  if (!['0.1.0', '0.1.1'].includes(version)) throw Error('Only the reviewed lab version pair is allowed')
  const base = require('js-yaml').load(fs.readFileSync(path.join(__dirname, '..', 'electron-builder.yml'), 'utf8'))
  const lab = {
    appId: LAB_ID, productName: LAB_NAME, executableName: 'PortScope Signing Lab', forceCodeSigning: true,
    directories: { output },
    extraMetadata: { name: 'portscope-signing-lab', version, portscopeDistribution: 'nsis', portscopeSigningLab: state.id },
    files: [{ from: bundle, to: 'out', filter: ['**/*'] }, 'assets/portscope.ico', 'assets/icons/256.png', 'package.json'],
    extraResources: [
      { from: 'scripts/verify-signatures.cjs', to: 'signature-verification/verify-signatures.cjs' },
      { from: 'scripts/verify-windows-signature.ps1', to: 'signature-verification/verify-windows-signature.ps1' },
    ],
    publish: [{ provider: 'generic', url: LAB_FEED, channel: 'latest' }],
    win: { verifyUpdateCodeSignature: true, files: nativePrebuildExclusions('win32', 'x64'), signExts: ['.dll', '.node'], signtoolOptions: { publisherName: state.publisher, signingHashAlgorithms: ['sha256'] } },
    nsis: { shortcutName: LAB_NAME, uninstallDisplayName: LAB_NAME, artifactName: 'PortScope-${version}-win-${arch}-setup.${ext}' },
  }
  // This complete configuration is written to its own file and passed as the
  // builder config path. Passing a partial object causes builder's array merge
  // to retain the normal out/**/* payload alongside the isolated lab bundle.
  return { ...base, ...lab, extends: null, win: { ...base.win, ...lab.win }, nsis: { ...base.nsis, ...lab.nsis } }
}

module.exports = { ACK, LAB_FEED, LAB_ID, LAB_NAME, LAB_PORT, validateState, readState, labConfiguration }
