const path = require('node:path')
const target = process.argv[2]
const targets = { dir: ['win32', 'WINDOWS', 'dir'], nsis: ['win32', 'WINDOWS', 'nsis'], portable: ['win32', 'WINDOWS', 'portable'], windows: ['win32', 'WINDOWS', null], mac: ['darwin', 'MAC', null], linux: ['linux', 'LINUX', null], deb: ['linux', 'LINUX', 'deb'], appimage: ['linux', 'LINUX', 'AppImage'] }
if (!targets[target]) throw Error('Unknown package target')
const [platform, platformName, builderTarget] = targets[target]
if (process.platform !== platform) throw Error(`Build ${target} on a ${platform} host`)
if (!(platform === 'darwin' ? ['x64', 'arm64'] : ['x64']).includes(process.arch)) throw Error(`Unsupported build architecture: ${process.arch}`)
const homepage = process.env.PORTSCOPE_HOMEPAGE || (process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}` : '')
if (platform === 'linux' && target !== 'appimage') {
  let url
  try { url = new URL(homepage) } catch { throw Error('Set PORTSCOPE_HOMEPAGE to the real project URL for Debian package metadata') }
  if (!['https:', 'http:'].includes(url.protocol)) throw Error('PORTSCOPE_HOMEPAGE must be an HTTP(S) URL')
}
// Local preview builds must not use credentials that happen to be in the environment.
process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'
for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD', 'CSC_NAME', 'WIN_CSC_NAME', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']) delete process.env[key]
const { build, createTargets, Platform } = require('electron-builder')
const projectDir = path.resolve(__dirname, '..')
const options = { projectDir, targets: createTargets([Platform[platformName]], builderTarget, process.arch), publish: 'never' }
if (platform === 'linux' && homepage) options.config = { extraMetadata: { homepage } }
build(options).then(artifactPaths => {
  if (target !== 'dir') require('./checksums.cjs')(platform, process.arch, target, artifactPaths, path.join(projectDir, 'release'))
}).catch(error => { console.error(error); process.exitCode = 1 })
