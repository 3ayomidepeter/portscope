// Deliberately separate from unsigned previews. No command here publishes assets.
const fs = require('node:fs')
const path = require('node:path')
const yaml = require('js-yaml')
const { execFileSync } = require('node:child_process')
const { productionPolicy } = require('./release-policy.cjs')
const root = path.resolve(__dirname, '..')

function assertProductionInput(project = root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8'))
  if (pkg.name !== 'portscope' || pkg.portscopeSigningLab) throw Error('Development signing-lab metadata cannot enter a production release')
  const config = yaml.load(fs.readFileSync(path.join(project, 'electron-builder.yml'), 'utf8'))
  if (config.appId !== 'com.portscope.desktop' || config.productName !== 'PortScope' || config.publish?.provider !== 'github' || config.publish.owner !== '3ayomidepeter' || config.publish.repo !== 'portscope') throw Error('Unexpected production application identity or release source')
  const built = fs.readFileSync(path.join(project, 'out/main/index.js'), 'utf8')
  if (/__PORTSCOPE_SIGNING_LAB__|DEVELOPMENT SIGNING LAB|com\.portscope\.signinglab|127\.0\.0\.1:43187/.test(built)) throw Error('Development signing-lab code cannot enter a production release')
}

function nativeFiles(directory) {
  const found = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) throw Error('Unexpected symbolic link in Windows release payload')
    if (entry.isDirectory()) found.push(...nativeFiles(file))
    else if (/\.(exe|dll|node)$/i.test(entry.name)) found.push(file)
  }
  return found
}

function validatePublisherMetadata(file, publisher) {
  const metadata = yaml.load(fs.readFileSync(file, 'utf8'))
  const names = Array.isArray(metadata?.publisherName) ? metadata.publisherName : [metadata?.publisherName]
  if (names.length !== 1 || names[0] !== publisher) throw Error('Packaged update configuration is missing the exact approved publisher identity')
  if (metadata.provider !== 'github' || metadata.owner !== '3ayomidepeter' || metadata.repo !== 'portscope') throw Error('Packaged updater release source is not the approved repository')
}

function validateWindowsPayloadEvidence(evidence, appOutDir) {
  const required = ['PortScope.exe', 'resources/elevate.exe'].map(file => path.resolve(appOutDir, file).toLowerCase())
  if (!Array.isArray(evidence) || !required.every(file => evidence.some(item => typeof item.path === 'string' && path.resolve(item.path).toLowerCase() === file && item.status === 'Valid' && item.digest === 'SHA256' && item.timestampVerified === true))) throw Error('Windows payload verification did not confirm signed, timestamped PortScope.exe and finalized NSIS elevate.exe; no release manifest will be generated')
}

async function verifyFinalizedWindowsHelper(appOutDir, policy, verifyFiles = require('./verify-signatures.cjs').verifyWindowsFiles) {
  // Builder 26 signs the NSIS helper in temporary staging after afterSign, then
  // copies those same bytes here during build finalization. Await the whole build
  // before validating it; the application-signing hook cannot inventory it yet.
  const helper = path.resolve(appOutDir, 'resources/elevate.exe')
  try {
    if (!fs.lstatSync(helper).isFile()) throw Error('Not a regular file')
  } catch (error) {
    throw Error('Finalized NSIS elevate.exe is missing or not a regular file; no release manifest will be generated', { cause: error })
  }
  return verifyFiles([helper], policy)
}

function electronViteCommand() {
  const manifest = require.resolve('electron-vite/package.json')
  const executable = require(manifest).bin['electron-vite']
  const resolved = path.resolve(path.dirname(manifest), executable)
  const relative = path.relative(path.dirname(manifest), resolved)
  if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.statSync(resolved).isFile()) throw Error('Invalid installed Electron Vite command')
  return resolved
}

async function main(target = process.argv[2]) {
  const platform = { win: 'win32', mac: 'darwin' }[target]
  if (!platform || platform !== process.platform) throw Error('Use release:win on Windows or release:mac on macOS')
  // Fail before bundling, downloading tools or creating output when credentials are absent.
  const policy = productionPolicy(platform, process.arch)
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'true'
  execFileSync(process.execPath, [electronViteCommand(), 'build'], { cwd: root, stdio: 'inherit' })
  assertProductionInput()
  const parent = path.join(root, 'release', 'signed')
  fs.mkdirSync(parent, { recursive: true })
  const output = fs.mkdtempSync(path.join(parent, `${target}-${process.arch}-`))
  const { createTargets, Platform } = require('electron-builder')
  const { buildWithArtifacts } = require('./build-with-artifacts.cjs')
  const verifier = require('./verify-signatures.cjs')
  const payloadEvidence = []
  const config = {
    ...policy.config, directories: { output },
    artifactBuildCompleted: event => require('./notarize-dmg.cjs').notarizeDmgArtifact(event),
    extraMetadata: { portscopeDistribution: target === 'win' ? 'nsis' : 'mac', portscopeReleaseKind: 'signed-candidate' },
    afterSign: async context => {
      if (platform === 'win32') payloadEvidence.push(...await verifier.verifyWindowsFiles(nativeFiles(context.appOutDir), policy.verifier))
    },
  }
  const paths = await buildWithArtifacts({ projectDir: root, publish: 'never', targets: createTargets([target === 'win' ? Platform.WINDOWS : Platform.MAC], null, process.arch), config })
  const distributionEvidence = []
  if (target === 'win') {
    payloadEvidence.push(...await verifyFinalizedWindowsHelper(path.join(output, 'win-unpacked'), policy.verifier))
    validateWindowsPayloadEvidence(payloadEvidence, path.join(output, 'win-unpacked'))
    validatePublisherMetadata(path.join(output, 'win-unpacked/resources/app-update.yml'), policy.verifier.publisher)
    distributionEvidence.push(...await verifier.verifyWindowsFiles(paths.filter(file => file.endsWith('.exe')), policy.verifier))
  } else {
    const app = path.join(output, process.arch === 'arm64' ? 'mac-arm64' : 'mac', 'PortScope.app')
    distributionEvidence.push(await verifier.verifyMacApplication(app, policy.verifier))
    for (const dmg of paths.filter(file => file.endsWith('.dmg'))) distributionEvidence.push(await verifier.verifyMacDmg(dmg, policy.verifier))
  }
  // Only validated artifacts receive a release manifest/evidence; failures remain diagnostic output.
  require('./checksums.cjs')(platform, process.arch, target === 'win' ? 'windows' : 'mac', paths, output, { requireUpdateMetadata: true })
  const evidence = { verifiedAt: new Date().toISOString(), version: require('../package.json').version, platform, arch: process.arch, output, publishing: false, installationEnabled: false, payloadEvidence, distributionEvidence }
  fs.writeFileSync(path.join(output, 'SIGNATURES.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log(`Validated signed candidate: ${output}. Installation remains disabled pending signed-upgrade acceptance.`)
}

module.exports = { assertProductionInput, nativeFiles, validatePublisherMetadata, validateWindowsPayloadEvidence, verifyFinalizedWindowsHelper, electronViteCommand, main }
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1 })
