const { spawnSync } = require('node:child_process')
const path = require('node:path')
const target = process.argv[2]
const targets = { dir: ['win32', 'win', null], nsis: ['win32', 'win', 'nsis'], portable: ['win32', 'win', 'portable'], mac: ['darwin', 'mac', null], linux: ['linux', 'linux', null], deb: ['linux', 'linux', 'deb'], appimage: ['linux', 'linux', 'AppImage'] }
if (!targets[target]) throw Error('Unknown package target')
const [platform, flag, builderTarget] = targets[target]
if (process.platform !== platform) throw Error(`Build ${target} on a ${platform} host`)
if (!(platform === 'darwin' ? ['x64', 'arm64'] : ['x64']).includes(process.arch)) throw Error(`Unsupported build architecture: ${process.arch}`)
const homepage = process.env.PORTSCOPE_HOMEPAGE || (process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}` : '')
if (platform === 'linux' && target !== 'appimage') {
  let url
  try { url = new URL(homepage) } catch { throw Error('Set PORTSCOPE_HOMEPAGE to the real project URL for Debian package metadata') }
  if (!['https:', 'http:'].includes(url.protocol)) throw Error('PORTSCOPE_HOMEPAGE must be an HTTP(S) URL')
}
// Local preview builds must not use credentials that happen to be in the environment.
const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD', 'CSC_NAME', 'WIN_CSC_NAME', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']) delete env[key]
const cli = require.resolve('electron-builder/cli.js')
const args = [cli, `--${flag}`, ...(builderTarget ? [builderTarget] : []), `--${process.arch}`, '--publish', 'never', ...(target === 'dir' ? ['--dir'] : []), ...(platform === 'linux' && homepage ? [`--config.extraMetadata.homepage=${homepage}`] : [])]
const result = spawnSync(process.execPath, args, { cwd: path.join(__dirname, '..'), env, stdio: 'inherit' })
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status || 1)
if (target !== 'dir') require('./checksums.cjs')(platform, process.arch)
