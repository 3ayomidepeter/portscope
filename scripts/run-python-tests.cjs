const { spawn } = require('node:child_process')
const path = require('node:path')
const { pythonExecutable } = require('./python-emulator.cjs')
const child = spawn(pythonExecutable(), ['-m', 'pytest', 'emulator/tests', '-q'], {
  cwd: path.resolve(__dirname, '..'), stdio: 'inherit', windowsHide: true,
  env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
})
child.once('error', error => { console.error(error.message); process.exitCode = 1 })
child.once('close', code => { process.exitCode = code ?? 1 })
