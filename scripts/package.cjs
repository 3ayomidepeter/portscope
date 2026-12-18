const { spawnSync } = require('node:child_process')
const path = require('node:path')
const target = process.argv[2]
if (!['dir', 'nsis', 'portable'].includes(target)) throw Error('Expected dir, nsis or portable')
// Local preview builds must not use credentials that happen to be in the environment.
const env = { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD', 'CSC_NAME', 'WIN_CSC_NAME']) delete env[key]
const cli = require.resolve('electron-builder/cli.js')
const args = [cli, '--win', ...(target === 'dir' ? [] : [target]), '--x64', '--publish', 'never', ...(target === 'dir' ? ['--dir'] : [])]
const result = spawnSync(process.execPath, args, { cwd: path.join(__dirname, '..'), env, stdio: 'inherit' })
if (result.error) throw result.error
if (result.status !== 0) process.exit(result.status || 1)
if (target !== 'dir') require('./checksums.cjs')
