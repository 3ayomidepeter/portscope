// Explicitly invoked inside the disposable Windows VM only. Never called by CI/preview builds.
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { readState, labConfiguration, LAB_FEED } = require('./signing-lab.cjs')
const { hashFile } = require('./update-artifacts.cjs')
const { buildWithArtifacts } = require('./build-with-artifacts.cjs')
const { validateSigningPassword } = require('./release-policy.cjs')
const root = path.resolve(__dirname, '..')

function configSource(state, bundle) {
  const publicIdentity = { id: state.id, publisher: state.publisher, certificateSha256: state.certificateSha256, feed: LAB_FEED }
  const quoted = value => JSON.stringify(value.replaceAll('\\', '/'))
  return `import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
export default {
 main: { resolve: { alias: [{ find: './services/update-provider-factory', replacement: ${quoted(path.join(root, 'scripts/signing-lab-provider.ts'))} }] },
  define: { __PORTSCOPE_SIGNING_LAB__: ${JSON.stringify(JSON.stringify(publicIdentity))} },
  build: { outDir: ${quoted(path.join(bundle, 'main'))}, rollupOptions: { input: { index: ${quoted(path.join(root, 'scripts/signing-lab-entry.ts'))} } } } },
 preload: { build: { outDir: ${quoted(path.join(bundle, 'preload'))} } },
 renderer: { plugins: [react(), tailwindcss()], build: { outDir: ${quoted(path.join(bundle, 'renderer'))} } }
};\n`
}

async function buildLabBundle(state, output) {
  // This compile-only function needs PUBLIC fixture identity, never a private key,
  // and is safe to run on the development host without certificate/trust actions.
  require('./signing-lab.cjs').validateState(state)
  const base = path.join(root, 'release', 'signing-lab')
  const destination = path.resolve(output)
  if (!destination.startsWith(base + path.sep)) throw Error('Compile-only lab output must remain inside release/signing-lab')
  fs.mkdirSync(destination, { recursive: true })
  const bundle = path.join(destination, 'out'), configFile = path.join(destination, 'electron.vite.lab.config.mjs')
  fs.writeFileSync(configFile, configSource(state, bundle))
  const { build } = await import('electron-vite')
  await build({ configFile })
  const main = fs.readFileSync(path.join(bundle, 'main', 'index.js'), 'utf8')
  if (!main.includes('DEVELOPMENT SIGNING LAB') || !main.includes(state.certificateSha256) || !main.includes(LAB_FEED)) throw Error('The compiled main entry did not select the reviewed isolated lab provider')
  if (!main.includes('PortScopeSigningLab-')) throw Error('The compiled lab entry is missing its isolated user-data profile')
  return bundle
}

function validateLabUpdateConfig(file, state) {
  const yaml = require('js-yaml')
  if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== path.resolve(file)) throw Error('Generated update configuration must be a regular file')
  const info = yaml.load(fs.readFileSync(file, 'utf8'), { schema: yaml.JSON_SCHEMA })
  const publishers = typeof info?.publisherName === 'string' ? [info.publisherName] : info?.publisherName
  if (info?.provider !== 'generic' || info.url !== LAB_FEED || info.channel !== 'latest' || !Array.isArray(publishers) || publishers.length !== 1 || publishers[0] !== state.publisher) throw Error('Generated app-update.yml must contain the exact lab feed and expected publisher; SDK verification cannot be optional')
  return info
}

function windowsCodeFiles(directory) {
  const files = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) throw Error('Unexpected link in lab application payload')
    if (entry.isDirectory()) files.push(...windowsCodeFiles(file))
    else if (entry.isFile() && /\.(exe|dll|node)$/i.test(entry.name)) files.push(file)
  }
  return files
}

function validateLabCredentials(state, env = process.env) {
  if (env.CSC_LINK !== state.pfxPath || env.WIN_CSC_LINK !== state.pfxPath) throw Error('Run the PowerShell Build action to inject only this VM lab credential')
  validateSigningPassword(env.CSC_KEY_PASSWORD, 'CSC_KEY_PASSWORD')
  validateSigningPassword(env.WIN_CSC_KEY_PASSWORD, 'WIN_CSC_KEY_PASSWORD')
  if (env.CSC_KEY_PASSWORD !== env.WIN_CSC_KEY_PASSWORD) throw Error('Lab signing password variables must match')
}

async function main(stateFile, acknowledge) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Signed NSIS lab fixtures require Windows x64 inside a disposable VM')
  const state = readState(stateFile)
  const validation = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'signing-lab.ps1'), '-Action', 'Validate', '-StateFile', path.resolve(stateFile), '-AcknowledgeDisposableVm', acknowledge || ''], { shell: false, windowsHide: true, stdio: 'inherit' })
  if (validation.error || validation.status !== 0) throw Error('Disposable VM validation failed; no signed fixture build was started')
  validateLabCredentials(state)
  const original = { package: hashFile(path.join(root, 'package.json')), lock: hashFile(path.join(root, 'package-lock.json')) }
  const directory = path.join(root, 'release', 'signing-lab')
  fs.mkdirSync(directory, { recursive: true })
  const run = fs.mkdtempSync(path.join(directory, 'run-'))
  const manifest = { kind: 'DEVELOPMENT-SIGNED-VM-ONLY', id: state.id, publisher: state.publisher, certificateSha256: state.certificateSha256, feed: LAB_FEED, original, createdAt: new Date().toISOString(), builds: [] }
  try {
    const bundle = await buildLabBundle(state, run)
    const { createTargets, Platform } = require('electron-builder')
    const { verifyWindowsFiles } = require('./verify-signatures.cjs')
    for (const version of ['0.1.0', '0.1.1']) {
      const output = path.join(run, version)
      const builderConfig = path.join(run, `builder-${version}.lab.json`)
      fs.writeFileSync(builderConfig, JSON.stringify(labConfiguration(state, version, output, bundle), null, 2) + '\n')
      const artifacts = await buildWithArtifacts({ projectDir: root, targets: createTargets([Platform.WINDOWS], 'nsis', 'x64'), publish: 'never', config: builderConfig })
      require('./checksums.cjs')('win32', 'x64', 'nsis', artifacts, output, { version, requireUpdateMetadata: true })
      const executable = path.join(output, 'win-unpacked', 'PortScope Signing Lab.exe')
      const installer = artifacts.find(file => file.endsWith('-setup.exe'))
      if (!installer) throw Error('The signed lab NSIS installer is missing')
      const updateConfiguration = validateLabUpdateConfig(path.join(output, 'win-unpacked', 'resources', 'app-update.yml'), state)
      const codeFiles = windowsCodeFiles(path.join(output, 'win-unpacked'))
      if (!codeFiles.includes(executable) || !codeFiles.some(file => file.endsWith('.node') && file.includes(`${path.sep}win32-x64${path.sep}`))) throw Error('Lab app executable or Windows x64 native binding is missing')
      const signatures = await verifyWindowsFiles([...codeFiles, installer], { publisher: state.publisher, certificateSha256: state.certificateSha256, requireTimestamp: false })
      manifest.builds.push({ version, output, executable, installer, updateConfiguration, signatures, size: fs.statSync(installer).size, sha256: hashFile(installer) })
      fs.writeFileSync(path.join(run, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
    }
    console.log(`DEVELOPMENT_SIGNED_LAB_MANIFEST=${path.join(run, 'manifest.json')}`)
  } finally {
    if (original.package !== hashFile(path.join(root, 'package.json')) || original.lock !== hashFile(path.join(root, 'package-lock.json'))) throw Error('Source package metadata changed during lab fixture generation')
  }
}

module.exports = { configSource, buildLabBundle, validateLabUpdateConfig, windowsCodeFiles, validateLabCredentials }
if (require.main === module) main(process.argv[2], process.argv[3]).catch(error => { console.error(error); process.exitCode = 1 })
