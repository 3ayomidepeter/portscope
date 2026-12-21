// Process-controller unit tests only. These mocks never stand in for the
// separate serial-python.integration.ts native PTY data-exchange tests.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough, Writable } = require('node:stream')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

function controller({ platform = 'linux', manifest = value => value } = {}) {
  let child, spawnCalls = 0, shutdowns = 0, spawnedArguments
  const source = readFileSync(path.join(__dirname, 'python-serial.cjs'), 'utf8')
  const module = { exports: {} }
  const spawn = (_executable, args) => {
    spawnCalls++
    spawnedArguments = args
    child = new EventEmitter(); child.pid = 4242; child.exitCode = null; child.signalCode = null
    child.stdout = new PassThrough(); child.stderr = new PassThrough()
    child.stdin = new Writable({ write(chunk, _encoding, callback) {
      if (chunk.toString().includes('SHUTDOWN')) {
        shutdowns++
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({ event: 'stopped', openHandles: 0 }) + '\n')
          child.exitCode = 0; child.emit('close', 0, null)
        })
      }
      callback()
    } })
    queueMicrotask(() => child.stdout.write(JSON.stringify(manifest({ event: 'ready', transport: 'serial', protocol: 'portscope-pty-v1',
      token: args[args.indexOf('--token') + 1], pid: child.pid, path: '/dev/pts/12', emulatorPath: '/dev/pts/13',
      masters: { application: 4, emulator: 6 }, settings: { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' },
    })) + '\n'))
    return child
  }
  const injected = {
    'node:child_process': { spawn },
    'node:crypto': { randomUUID: () => 'ownership-challenge-for-test' },
    'node:fs': {
      lstatSync: () => ({ isCharacterDevice: () => true }), realpathSync: value => value,
      readFileSync: file => { assert.match(file, /^\/proc\/4242\/fdinfo\/[46]$/); return `tty-index:\t${file.endsWith('/4') ? 12 : 13}\n` },
    },
    'node:path': path,
    './python-emulator.cjs': { pythonExecutable: () => '/fixture/python' },
  }
  vm.runInNewContext(source, { module, __dirname, process: { platform, env: {} }, setTimeout, clearTimeout,
    require: name => { if (!Object.hasOwn(injected, name)) throw Error(`Unexpected test require: ${name}`); return injected[name] },
  }, { filename: 'python-serial.cjs' })
  return { api: module.exports, child: () => child, spawnCalls: () => spawnCalls, shutdowns: () => shutdowns, arguments: () => spawnedArguments }
}

test('virtual serial process helper rejects non-Linux and caller-supplied endpoint arguments before spawning', async () => {
  const windows = controller({ platform: 'win32' })
  await assert.rejects(windows.api.startSerialFixture(), /requires Linux/)
  assert.equal(windows.spawnCalls(), 0)
  const linux = controller()
  await assert.rejects(linux.api.startSerialFixture({ args: ['--path', '/dev/ttyS0'] }), /Unsupported/)
  await assert.rejects(linux.api.startSerialFixture({ args: ['--token', 'replacement'] }), /Unsupported/)
  assert.equal(linux.spawnCalls(), 0)
})

test('virtual serial process helper verifies ownership and rejects copied fixture capabilities', async () => {
  const value = controller(), fixture = await value.api.startSerialFixture()
  assert.doesNotThrow(() => value.api.assertOwnedEndpoint(fixture, '/dev/pts/12'))
  assert.throws(() => value.api.assertOwnedEndpoint({ ...fixture }, '/dev/pts/12'), /owned/)
  assert.throws(() => value.api.assertOwnedEndpoint(fixture, '/dev/ttyS0'), /owned/)
  await fixture.stop()
  assert.throws(() => value.api.assertOwnedEndpoint(fixture, '/dev/pts/12'), /owned/)
  assert.equal(value.shutdowns(), 1)
})

test('virtual serial process helper rejects mismatched handshake and shuts down the owned child', async () => {
  const value = controller({ manifest: event => ({ ...event, token: 'incorrect-challenge' }) })
  await assert.rejects(value.api.startSerialFixture(), /ownership handshake/)
  assert.equal(value.shutdowns(), 1)
})

test('malformed diagnostics after readiness revoke ownership and remain fatal after graceful child shutdown', async () => {
  const value = controller(), fixture = await value.api.startSerialFixture()
  value.child().stdout.write('not-json\n')
  assert.throws(() => value.api.assertOwnedEndpoint(fixture, fixture.path), /owned|diagnostic JSON/)
  await assert.rejects(fixture.reset(), /diagnostic JSON/)
  await assert.rejects(fixture.stop(), /diagnostic JSON/)
  assert.equal(value.shutdowns(), 1)
})

test('oversized diagnostics after readiness cannot be silently ignored', async () => {
  const value = controller(), fixture = await value.api.startSerialFixture()
  value.child().stdout.write('x'.repeat(65537))
  await assert.rejects(fixture.stop(), /exceeded its bound/)
  assert.equal(value.shutdowns(), 1)
})

test('firmware storage option preserves generated serial endpoints and ownership validation', async () => {
  const value = controller(), directory = '/workspace/test-results/generated-firmware'
  const fixture = await value.api.startSerialFixture({ args: ['--firmware-dir', directory] })
  const args = value.arguments()
  assert.equal(args[args.indexOf('--firmware-dir') + 1], directory)
  assert.equal(args[args.indexOf('-m') + 1], 'portscope_emulator.virtual_serial')
  assert.ok(!args.includes('--path'))
  assert.equal(fixture.path, '/dev/pts/12')
  assert.doesNotThrow(() => value.api.assertOwnedEndpoint(fixture, fixture.path))
  await fixture.stop()
  assert.throws(() => value.api.assertOwnedEndpoint(fixture, fixture.path), /owned/i)
})
