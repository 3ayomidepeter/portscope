// Test infrastructure only. The desktop application never launches Python.
const { spawn } = require('node:child_process')
const { existsSync } = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
function pythonExecutable() {
  const executable = process.env.PORTSCOPE_TEST_PYTHON || path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  if (!existsSync(executable)) throw Error(`Python test environment missing at ${executable}. Create .venv and install emulator/requirements.txt, or set PORTSCOPE_TEST_PYTHON to a Python executable.`)
  return executable
}

async function startEmulator({ port = 0, args = [], trace = true } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !Array.isArray(args) || !args.every(value => typeof value === 'string')) throw Error('Invalid emulator test configuration')
  const child = spawn(pythonExecutable(), ['-u', '-m', 'portscope_emulator', '--port', String(port), '--control-stdin', ...(trace ? ['--trace-requests'] : []), ...args], {
    cwd: path.join(root, 'emulator'), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
  })
  const events = []
  let pending = '', stderr = '', stopped = false, stopping, settleReady, failReady, startupTimer
  const ready = new Promise((resolve, reject) => { settleReady = resolve; failReady = reject })
  const exited = new Promise(resolve => {
    child.once('close', (code, signal) => {
      clearTimeout(startupTimer)
      failReady(Error(`Python emulator exited before readiness (${code ?? signal}): ${stderr}`))
      resolve({ code, signal })
    })
  })
  // Never leave a rejected readiness promise unobserved while initiating cleanup.
  void ready.catch(() => {})
  child.once('error', error => failReady(Error(`Python emulator launch failed: ${error.message}`)))
  child.stdin.on('error', error => { if (!stopped) failReady(Error(`Python emulator control pipe failed: ${error.message}`)) })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    pending += chunk
    if (pending.length > 65536) { failReady(Error('Python emulator diagnostic output exceeded its bound')); pending = ''; return }
    let newline
    while ((newline = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, newline).trim(); pending = pending.slice(newline + 1)
      if (!line) continue
      let event
      try { event = JSON.parse(line) } catch { failReady(Error('Invalid emulator diagnostic JSON')); continue }
      if (!event || typeof event !== 'object') { failReady(Error('Invalid emulator diagnostic event')); continue }
      events.push(event); if (events.length > 100) events.shift()
      if (event.event === 'ready') {
        if (event.host !== '127.0.0.1' || !Number.isInteger(event.port) || event.port < 1 || event.port > 65535 || (port && event.port !== port)) failReady(Error('Invalid emulator listening endpoint'))
        else { clearTimeout(startupTimer); settleReady(event.port) }
      }
    }
  })
  async function stop() {
    if (stopping) return stopping
    stopped = true
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end('SHUTDOWN\n')
    stopping = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error(`Python emulator ${child.pid} did not shut down gracefully: ${stderr}`)), 10000)
      void exited.then(result => { clearTimeout(timer); result.code === 0 ? resolve(result) : reject(Error(`Python emulator failed (${result.code ?? result.signal}): ${stderr}`)) })
    })
    return stopping
  }
  startupTimer = setTimeout(() => failReady(Error(`Python emulator startup timed out: ${stderr}`)), 15000)
  try {
    const actualPort = await ready
    return { port: actualPort, pid: child.pid, events, stop, exited }
  } catch (error) {
    clearTimeout(startupTimer)
    await stop().catch(cleanup => { error.message += `; ${cleanup.message}` })
    throw error
  }
}

module.exports = { startEmulator, pythonExecutable }
