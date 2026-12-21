// Linux test infrastructure only. This module is never imported by the app.
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { lstatSync, realpathSync, readFileSync } = require('node:fs')
const path = require('node:path')
const { pythonExecutable } = require('./python-emulator.cjs')

const ownedFixtures = new WeakMap()
const root = path.resolve(__dirname, '..')

function verifyEndpoint(child, ready, endpoint, master) {
  if (!/^\/dev\/pts\/\d+$/.test(endpoint) || realpathSync(endpoint) !== endpoint || !lstatSync(endpoint).isCharacterDevice()) throw Error('Fixture endpoint is not a canonical PTY character device')
  if (!Number.isInteger(master) || master < 0) throw Error('Fixture master descriptor is invalid')
  const info = readFileSync(`/proc/${child.pid}/fdinfo/${master}`, 'utf8')
  const tty = info.match(/^tty-index:\s*(\d+)\s*$/m)
  if (!tty || endpoint !== `/dev/pts/${tty[1]}`) throw Error('PTY master ownership does not match the created child and endpoint')
  if (child.exitCode !== null || child.signalCode !== null || ready.pid !== child.pid) throw Error('Fixture process is no longer alive')
}

function assertOwnedEndpoint(fixture, endpoint) {
  const record = ownedFixtures.get(fixture)
  if (!record || record.stopped || endpoint !== record.ready.path) throw Error('Serial endpoint is not owned by an active test fixture')
  if (record.error) throw record.error
  verifyEndpoint(record.child, record.ready, endpoint, record.ready.masters.application)
}

async function startSerialFixture({ args = [] } = {}) {
  if (process.platform !== 'linux') throw Error('Real virtual serial integration requires Linux PTYs')
  if (!Array.isArray(args) || !args.every(value => typeof value === 'string')) throw Error('Invalid virtual serial fixture arguments')
  // Only fault controls and emulator firmware storage are accepted; endpoint and ownership
  // arguments are generated here and cannot be replaced by test callers.
  const allowed = new Set(['--latency-ms', '--fragment-size', '--fragment-delay-ms', '--fault', '--firmware-dir'])
  for (let index = 0; index < args.length; index += 2) {
    if (!allowed.has(args[index]) || index + 1 >= args.length || args[index + 1].startsWith('--')) throw Error('Unsupported virtual serial fixture argument')
  }
  const token = randomUUID()
  const child = spawn(pythonExecutable(), ['-u', '-m', 'portscope_emulator.virtual_serial', '--control-stdin', '--trace-requests', '--token', token, ...args], {
    cwd: path.join(root, 'emulator'), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
  })
  const events = [], waiters = new Set()
  let pending = '', stderr = '', startupTimer, stopped = false, stopping, resetting, fixture, fatalError
  let resolveReady, rejectReady
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  void ready.catch(() => {})
  const exited = new Promise(resolve => child.once('close', (code, signal) => {
    clearTimeout(startupTimer); stopped = true
    if (fixture) ownedFixtures.get(fixture).stopped = true
    const error = Error(`Virtual serial child exited (${code ?? signal}): ${stderr}`)
    rejectReady(error)
    for (const waiter of waiters) waiter.reject(error)
    waiters.clear(); resolve({ code, signal })
  }))
  function fail(error) {
    fatalError ??= error
    if (fixture) ownedFixtures.get(fixture).error = fatalError
    rejectReady(fatalError); for (const waiter of waiters) waiter.reject(fatalError); waiters.clear()
    if (fixture && !stopping) void stop().catch(() => {})
  }
  child.once('error', error => fail(Error(`Virtual serial launch failed: ${error.message}`)))
  child.stdin.on('error', error => { if (!stopped) fail(Error(`Virtual serial control pipe failed: ${error.message}`)) })
  child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192) })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    pending += chunk
    if (pending.length > 65536) { pending = ''; fail(Error('Virtual serial diagnostic output exceeded its bound')); return }
    let newline
    while ((newline = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, newline).trim(); pending = pending.slice(newline + 1)
      if (!line) continue
      let event
      try { event = JSON.parse(line) } catch { fail(Error('Invalid virtual serial diagnostic JSON')); continue }
      if (!event || typeof event !== 'object') { fail(Error('Invalid virtual serial diagnostic event')); continue }
      events.push(event); if (events.length > 512) events.shift()
      if (event.event === 'ready') {
        try {
          if (event.transport !== 'serial' || event.protocol !== 'portscope-pty-v1' || event.token !== token || event.pid !== child.pid || event.path === event.emulatorPath) throw Error('Invalid virtual serial ownership handshake')
          const expectedSettings = { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' }
          if (!event.settings || !Object.entries(expectedSettings).every(([key, value]) => event.settings[key] === value) || Object.keys(event.settings).length !== Object.keys(expectedSettings).length) throw Error('Unexpected virtual serial settings')
          verifyEndpoint(child, event, event.path, event.masters?.application)
          verifyEndpoint(child, event, event.emulatorPath, event.masters?.emulator)
          clearTimeout(startupTimer); resolveReady(event)
        } catch (error) { fail(error) }
      }
      for (const waiter of waiters) if (waiter.match(event)) { waiters.delete(waiter); waiter.resolve(event) }
    }
  })
  function waitForEvent(match, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiters.delete(waiter); reject(Error(`Virtual serial ${label} timed out: ${stderr}`)) }, 5000)
      const waiter = { match, resolve: value => { clearTimeout(timer); resolve(value) }, reject: error => { clearTimeout(timer); reject(error) } }
      waiters.add(waiter)
    })
  }
  function reset() {
    if (fatalError) return Promise.reject(fatalError)
    if (stopped || !fixture) return Promise.reject(Error('Virtual serial fixture is stopped'))
    if (resetting) return Promise.reject(Error('Virtual serial reset already pending'))
    const response = waitForEvent(event => event.event === 'reset', 'reset')
    child.stdin.write('RESET\n')
    resetting = response.finally(() => { resetting = undefined })
    return resetting
  }
  function stop() {
    if (stopping) return stopping
    if (fixture) ownedFixtures.get(fixture).stopped = true
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end('SHUTDOWN\n')
    stopping = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error(`Virtual serial child ${child.pid} did not shut down: ${stderr}`)), 10000)
      void exited.then(result => { clearTimeout(timer); if (fatalError) reject(fatalError); else result.code === 0 ? resolve(result) : reject(Error(`Virtual serial child failed (${result.code ?? result.signal}): ${stderr}`)) })
    })
    return stopping
  }
  startupTimer = setTimeout(() => fail(Error(`Virtual serial startup timed out: ${stderr}`)), 15000)
  try {
    const manifest = await ready
    fixture = { path: manifest.path, emulatorPath: manifest.emulatorPath, pid: child.pid, events, reset, stop, exited,
      terminate: () => { if (stopped) throw Error('Virtual serial fixture is stopped'); return child.kill('SIGTERM') },
      diagnostics: () => ({ pid: child.pid, path: manifest.path, emulatorPath: manifest.emulatorPath, events: [...events], stderr }),
    }
    ownedFixtures.set(fixture, { child, ready: manifest, stopped: false, error: fatalError })
    return fixture
  } catch (error) { clearTimeout(startupTimer); await stop().catch(cleanup => { error.message += `; ${cleanup.message}` }); throw error }
}

module.exports = { startSerialFixture, assertOwnedEndpoint }
