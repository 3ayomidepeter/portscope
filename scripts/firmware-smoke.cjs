// Host orchestrator: two genuinely separate Electron processes, one independent
// Python emulator, real generated binary files and a shared isolated profile.
const assert = require('node:assert/strict')
const { spawn, execFile } = require('node:child_process')
const { promisify } = require('node:util')
const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { startEmulator, pythonExecutable } = require('./python-emulator.cjs')

const root = path.resolve(__dirname, '..')
async function launch(stage, directory, port) {
  const environment = { ...process.env, PORTSCOPE_FIRMWARE_SMOKE_DIRECTORY: directory, PORTSCOPE_FIRMWARE_SMOKE_STAGE: stage, PORTSCOPE_FIRMWARE_SMOKE_PORT: String(port) }
  delete environment.ELECTRON_RUN_AS_NODE
  delete environment.ELECTRON_RENDERER_URL
  const child = spawn(require('electron'), [path.join(__dirname, 'firmware-smoke-electron.cjs')], {
    cwd: root, env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {
    const text = data.toString(); log = (log + text).slice(-1024 * 1024); process.stdout.write(text)
  })
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  await fs.writeFile(path.join(directory, `${stage}.log`), log)
  assert.equal(result.code, 0, `Electron ${stage} failed: ${result.code ?? result.signal}`)
  return { pid: child.pid, ...JSON.parse(await fs.readFile(path.join(directory, `${stage}.json`), 'utf8')) }
}
async function verifyActive(directory, version) {
  const state = JSON.parse(await fs.readFile(path.join(directory, 'device', 'state.json'), 'utf8'))
  assert.equal(state.firmwareVersion, version)
  const packageBytes = await fs.readFile(path.join(directory, 'fixtures', `firmware-${version}.psfw`))
  const payload = packageBytes.subarray(12 + packageBytes.readUInt32BE(8))
  assert.equal(state.activePackageDigest, createHash('sha256').update(packageBytes).digest('hex'))
  const actual = await fs.readFile(path.join(directory, 'device', `active-${state.activePackageDigest}.bin`))
  assert.ok(actual.equals(payload), `Activated ${version} payload differs from the selected source bytes`)
  return { firmwareVersion: version, bytes: actual.length, payloadSha256: createHash('sha256').update(actual).digest('hex'), checkpoint: state.checkpoint }
}
async function main() {
  const output = path.join(root, 'test-results', 'firmware-electron')
  await fs.mkdir(output, { recursive: true })
  const directory = await fs.mkdtemp(path.join(output, 'run-'))
  await fs.mkdir(path.join(directory, 'profile'))
  await promisify(execFile)(pythonExecutable(), ['-m', 'portscope_emulator.firmware_fixtures', '--output', path.join(directory, 'fixtures'), '--size', '262144'], {
    cwd: path.join(root, 'emulator'), windowsHide: true, timeout: 15000,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
  })
  const emulator = await startEmulator({ args: ['--firmware-dir', path.join(directory, 'device'), '--latency-ms', '20'] })
  console.log(`Firmware Electron walkthrough: Python PID ${emulator.pid}, output ${directory}`)
  try {
    const interrupted = await launch('interrupt', directory, emulator.port)
    const firstPayload = await verifyActive(directory, '1.1.0')
    assert.ok(firstPayload.checkpoint?.offset > 0 && firstPayload.checkpoint.offset < 262144, 'Expected an incomplete durable 1.2.0 checkpoint')
    const journal = JSON.parse(await fs.readFile(path.join(directory, 'profile', 'development-firmware-checkpoint.json'), 'utf8'))
    assert.ok(journal.confirmedBytes > 0 && journal.confirmedBytes <= firstPayload.checkpoint.offset)
    const resumed = await launch('resume', directory, emulator.port)
    assert.notEqual(resumed.pid, interrupted.pid, 'Application restart must launch a new OS process')
    assert.equal(resumed.recoveredBytes, journal.confirmedBytes)
    const finalPayload = await verifyActive(directory, '1.2.0')
    assert.equal(finalPayload.checkpoint, null)
    await assert.rejects(fs.access(path.join(directory, 'profile', 'development-firmware-checkpoint.json')), { code: 'ENOENT' })
    const evidence = { output: directory, pythonPid: emulator.pid, interrupted, resumed, firstPayload, finalPayload, actualElectronRestart: true, transport: 'localhost TCP to independent Python emulator', physicalHardwareAccess: false }
    await fs.writeFile(path.join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
    await fs.writeFile(path.join(output, 'latest.json'), JSON.stringify(evidence, null, 2) + '\n')
    console.log('Firmware Electron walkthrough passed:', JSON.stringify(evidence))
  } finally { assert.equal((await emulator.stop()).code, 0, 'Independent emulator must stop cleanly') }
}
main().catch(error => { console.error('Firmware Electron walkthrough failed:', error); process.exitCode = 1 })
