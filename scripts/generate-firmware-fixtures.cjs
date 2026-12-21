// Generate inert emulator-only files with the repository's Python environment.
const { spawn } = require('node:child_process')
const path = require('node:path')
const { pythonExecutable } = require('./python-emulator.cjs')
const child = spawn(pythonExecutable(), ['-m', 'portscope_emulator.firmware_fixtures',
  '--output', path.resolve(process.argv[2] || 'test-results/firmware/fixtures'), '--size', '262144'],
{ cwd: path.join(__dirname, '../emulator'), windowsHide: true, stdio: 'inherit', env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' } })
child.once('error', error => { console.error(error); process.exitCode = 1 })
child.once('exit', code => { process.exitCode = code ?? 1 })
