import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isMainThread, threadId } from 'node:worker_threads'
import { assertOwnedEndpoint, startSerialFixture, type SerialFixture } from '../../../scripts/python-serial.cjs'
import { createNativeSession, type NativeSerialSession } from '../../../scripts/serial-fixture'
import { generateFirmwareFixtures, sourceFirmwarePayload } from '../../../scripts/firmware-fixture'
import { FirmwareTransferService } from './firmware-transfer'

const fixtures: SerialFixture[] = [], sessions: NativeSerialSession[] = []
const firmwareServices: FirmwareTransferService[] = []
async function fixture(args: string[] = []) { const value = await startSerialFixture({ args }); fixtures.push(value); return value }
function session(value: SerialFixture, timeoutMs = 2000) { const result = createNativeSession(value, timeoutMs); sessions.push(result); return result }
async function waitFor(condition: () => boolean, label: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) { if (Date.now() >= deadline) throw Error(`Timed out: ${label}`); await new Promise(resolve => setTimeout(resolve, 10)) }
}
function assertHandlesClosed(value: NativeSerialSession) {
  for (const handle of value.handles) {
    expect(handle.isOpen).toBe(false)
    expect(handle.opening).toBe(false)
    expect(handle.closing).toBe(false)
    const binding = handle.port
    if (binding) {
      expect(binding.isOpen).toBe(false)
      expect(binding).toHaveProperty('fd', null)
      expect(binding).toHaveProperty('poller')
      if ('poller' in binding) {
        // Linux binding.close() stops/destroys the native poller and cancels
        // its waiters before its close promise (and stream callback) settles.
        for (const event of ['readable', 'writable', 'disconnect']) expect(binding.poller.listenerCount(event)).toBe(0)
      }
    }
    expect(handle.listenerCount('data')).toBe(0)
    expect(handle.listenerCount('close')).toBe(0)
    expect(handle.listenerCount('error')).toBe(0)
  }
}
afterEach(async context => {
  const errors: unknown[] = []
  const evidence = fixtures.map(value => value.diagnostics())
  for (const value of firmwareServices.splice(0)) try { await value.dispose() } catch (error) { errors.push(error) }
  for (const value of sessions.splice(0)) {
    try { await value.manager.dispose(); assertHandlesClosed(value) } catch (error) { errors.push(error) }
  }
  const finished = fixtures.splice(0)
  for (const value of finished) try {
    expect((await value.stop()).code).toBe(0)
    expect(value.events).toContainEqual(expect.objectContaining({ event: 'stopped', openHandles: 0 }))
  } catch (error) { errors.push(error) }
  // PTY numbers may be reused by a replacement child, so check paths only
  // after every owned fixture has stopped.
  for (const value of finished) try { expect(existsSync(value.path)).toBe(false); expect(existsSync(value.emulatorPath)).toBe(false) } catch (error) { errors.push(error) }
  if (process.platform === 'linux' && evidence.length) {
    const directory = resolve('test-results/serial-integration'); mkdirSync(directory, { recursive: true })
    writeFileSync(resolve(directory, `${context.task.name.replace(/[^a-z0-9]+/gi, '-').slice(0, 100)}.json`), JSON.stringify({
      test: context.task.name, runtime: process.versions, process: { pid: process.pid, isMainThread, threadId }, fixtures: evidence, cleanupErrors: errors.map(String),
    }, null, 2))
  }
  if (errors.length) throw new AggregateError(errors, 'Real virtual serial integration cleanup failed')
})

it('runs the native integration suite on the main thread of a forked process', () => {
  expect(isMainThread).toBe(true)
  expect(threadId).toBe(0)
})

// A Windows/macOS skip is explicit. Linux never substitutes sockets or mocks,
// and missing Python, PySerial, native bindings or /proc ownership checks fail.
describe.skipIf(process.platform !== 'linux')('real Linux PTY / PySerial / serialport integration', () => {
  // Also guard filtered test runs that omit the standalone configuration test.
  beforeAll(() => { expect(isMainThread, 'Native serial reads require the forks pool').toBe(true) })

  it('exchanges all seven commands through ConnectionManager, LineSession and native SerialTransport with exact byte counts', async () => {
    const python = await fixture(), value = session(python)
    const marker = `pty-${randomUUID()}-café`
    const commands = ['PING', 'VERSION', 'STATUS', 'INFO', `ECHO ${marker}`, 'UPTIME', 'HELP']
    expect((await value.manager.connect()).status).toBe('Connected')
    expect(value.handles[0].settings.binding).toBeDefined()
    expect(value.handles[0].port?.isOpen).toBe(true)
    const replies: string[] = []
    for (const command of commands) replies.push((await value.manager.command(command)).reply)
    expect(replies[0]).toBe('PONG'); expect(replies[1]).toBe('FW 1.0.0'); expect(replies[2]).toBe('STATE READY')
    expect(JSON.parse(replies[3].slice(5))).toEqual({ name: 'PortScope Test Device', id: 'EMU-001', firmware: '1.0.0', hardware: '1.0', state: 'READY' })
    expect(replies[4]).toBe(`ECHO ${marker}`); expect(replies[5]).toMatch(/^UPTIME \d+$/)
    expect(replies[6]).toBe('COMMANDS PING VERSION STATUS INFO UPTIME ECHO HELP')
    await waitFor(() => python.events.some(event => event.command === `ECHO ${marker}` && event.reply === `ECHO ${marker}`), 'independent Python trace proves command origin')
    await waitFor(() => value.counters.txBytes === commands.reduce((total, command) => total + Buffer.byteLength(command + '\n'), 0), 'native write callbacks settle')
    expect(value.counters.rxBytes).toBe(replies.reduce((total, reply) => total + Buffer.byteLength(reply + '\n'), 0))
    await value.manager.disconnect(); assertHandlesClosed(value)
  })

  it('receives delayed PTY replies through the native poller across three clean connection cycles', async () => {
    const python = await fixture(['--latency-ms', '200'])
    for (let cycle = 0; cycle < 3; cycle++) {
      const value = session(python), command = `ECHO delayed-${cycle}-${randomUUID()}`
      await value.manager.connect()
      expect(value.handles[0].port?.isOpen).toBe(true)
      expect((await value.manager.command(command)).reply).toBe(command)
      expect(value.counters.rxChunks).toBeGreaterThan(0)
      expect(value.counters.rxBytes).toBe(Buffer.byteLength(command + '\n'))
      await waitFor(() => value.counters.txBytes === Buffer.byteLength(command + '\n'), 'delayed request native write callback settles')
      await waitFor(() => python.events.some(event => event.command === command && event.reply === command), 'delayed reply originated in Python')
      await value.manager.dispose()
      assertHandlesClosed(value)
    }
  })

  it('assembles UTF-8 fragmented responses and multiple serial write chunks without losing bytes', async () => {
    const python = await fixture(['--fragment-size', '1', '--fragment-delay-ms', '2']), value = session(python, 5000)
    await value.manager.connect()
    const command = `ECHO ${'café 🌍 '.repeat(10)}`, reply = (await value.manager.command(command)).reply
    expect(reply).toBe(command)
    await waitFor(() => python.events.filter(event => event.event === 'serial-write').reduce((total, event) => total + Number(event.bytes), 0) === Buffer.byteLength(reply + '\n'), 'Python write diagnostics arrive')
    const writes = python.events.filter(event => event.event === 'serial-write')
    expect(writes.length).toBeGreaterThan(1)
    expect(writes.every(event => event.bytes === 1)).toBe(true)
    expect(Buffer.concat(writes.map(event => Buffer.from(event.chunk as string, 'hex'))).toString('utf8')).toBe(reply + '\n')
    expect(value.counters.rxBytes).toBe(Buffer.byteLength(reply + '\n'))
    await waitFor(() => value.counters.txBytes === Buffer.byteLength(command + '\n'), 'fragmented request native write callback settles')
    expect(value.counters.txBytes).toBe(Buffer.byteLength(command + '\n'))
  })

  it('times out without retransmission and rejects late replies until an explicit reset establishes a new serial session', async () => {
    const python = await fixture(['--latency-ms', '500']), value = session(python, 100)
    await value.manager.connect()
    await expect(value.manager.command('ECHO old-session')).rejects.toThrow(/timed out/i)
    expect(value.manager.state).toBe('error'); assertHandlesClosed(value)
    await waitFor(() => python.events.some(event => event.event === 'serial-write'), 'old late response actually written on the PTY')
    expect(value.counters.rxBytes).toBe(0)
    await expect(value.manager.command('PING')).rejects.toThrow(/not connected/i)
    // This protocol carries no transaction identifiers. Reopening the same
    // serial wire alone cannot identify a stale reply: reset/drain the owned
    // emulator before reconnecting, rather than silently retrying commands.
    expect(await python.reset()).toMatchObject({ event: 'reset', generation: 1 })
    value.configuration.timeoutMs = 2000
    await value.manager.connect()
    expect((await value.manager.command('ECHO new-session')).reply).toBe('ECHO new-session')
    expect(value.counters.rxBytes).toBe(Buffer.byteLength('ECHO new-session\n'))
    expect(python.events.filter(event => event.command === 'ECHO old-session')).toHaveLength(1)
  })

  it('cancels a suppressed response when the port closes and reconnects after an explicit fixture reset', async () => {
    const python = await fixture(['--latency-ms', '200']), value = session(python)
    await value.manager.connect()
    const pending = value.manager.command('ECHO cancelled'), rejected = expect(pending).rejects.toThrow(/closed|cancel|session/i)
    await waitFor(() => python.events.some(event => event.command === 'ECHO cancelled'), 'request reached Python before port closure')
    await value.manager.disconnect(); await rejected; assertHandlesClosed(value)
    await python.reset(); await value.manager.connect()
    expect((await value.manager.command('PING')).reply).toBe('PONG')
    expect(python.events.filter(event => event.command === 'ECHO cancelled')).toHaveLength(1)
  })

  it('handles the configured response-timeout fault and removes native listeners', async () => {
    const python = await fixture(['--fault', 'timeout']), value = session(python, 100)
    await value.manager.connect()
    await expect(value.manager.command('PING')).rejects.toThrow(/timed out/i)
    expect(value.manager.state).toBe('error'); assertHandlesClosed(value)
    expect(value.counters).toMatchObject({ txBytes: 5, rxBytes: 0 })
  })

  it('detects independently terminated emulator process and revokes the old endpoint before replacement', async () => {
    const first = await fixture(), value = session(first)
    await value.manager.connect(); await value.manager.command('VERSION')
    expect(first.terminate()).toBe(true)
    expect((await first.exited).code).toBe(0)
    await waitFor(() => ['lost', 'error'].includes(value.manager.state), 'PTY hangup reaches ConnectionManager')
    await value.manager.dispose(); assertHandlesClosed(value)
    expect(() => assertOwnedEndpoint(first, first.path)).toThrow(/owned|active/i)
    const replacement = await fixture(), next = session(replacement)
    expect(replacement.pid).not.toBe(first.pid)
    await next.manager.connect(); expect((await next.manager.command('PING')).reply).toBe('PONG')
  })

  it('rejects pending requests after the unexpected-disconnect fault closes the PTY masters', async () => {
    const python = await fixture(['--fault', 'disconnect']), value = session(python)
    await value.manager.connect()
    await expect(value.manager.command('PING')).rejects.toThrow()
    expect(['lost', 'error']).toContain(value.manager.state)
    expect((await python.exited).code).toBe(0)
    await value.manager.dispose(); assertHandlesClosed(value)
  })

  it('rejects invalid responses through the real native binding and closes the damaged session', async () => {
    const python = await fixture(['--fault', 'invalid']), value = session(python)
    await value.manager.connect()
    await expect(value.manager.command('PING')).rejects.toThrow(/UTF-8/i)
    expect(value.manager.state).toBe('error'); expect(value.counters.rxBytes).toBe(3); assertHandlesClosed(value)
  })

  it('prevents duplicate connections and concurrent requests and disposes pending work', async () => {
    const python = await fixture(['--latency-ms', '300']), value = session(python)
    await value.manager.connect()
    await expect(value.manager.connect()).rejects.toThrow(/active/i)
    const pending = value.manager.command('PING'), rejected = expect(pending).rejects.toThrow(/closed|cancel/i)
    await expect(value.manager.command('VERSION')).rejects.toThrow(/pending/i)
    await value.manager.dispose(); await rejected; assertHandlesClosed(value)
    await expect(value.manager.connect()).rejects.toThrow(/disposed/i)
  })

  it('refuses unregistered fixture objects and paths outside the child-owned endpoint', async () => {
    const python = await fixture()
    expect(() => assertOwnedEndpoint({ ...python }, python.path)).toThrow(/owned/i)
    expect(() => assertOwnedEndpoint(python, '/dev/ttyS0')).toThrow(/owned/i)
    expect(() => assertOwnedEndpoint(python, python.emulatorPath)).toThrow(/owned/i)
    await python.stop()
    expect(() => createNativeSession(python)).toThrow(/owned/i)
  })

  it('transfers real binary firmware over native PTYs and resumes after independent emulator termination', async () => {
    const directory = resolve('test-results/serial-integration/firmware', randomUUID())
    const packages = await generateFirmwareFixtures(resolve(directory, 'packages'))
    let python = await fixture(['--firmware-dir', directory, '--latency-ms', '2']), native = session(python, 5000)
    const firmware = new FirmwareTransferService({ enabled: true, createTransport: () => native.createTransport(), config: () => native.configuration,
      journalPath: resolve(directory, 'client.json') })
    firmwareServices.push(firmware)
    await firmware.selectFile(packages.next); await firmware.start({ chunkSize: 4096 })
    await waitFor(() => !firmware.isActive && ['completed', 'error', 'interrupted'].includes(firmware.snapshot().state), 'native binary firmware completion', 15000)
    expect(firmware.snapshot(), firmware.snapshot().error).toMatchObject({ state: 'completed', confirmedBytes: 262144, progress: 100 })
    expect(native.counters.rxChunks).toBeGreaterThan(0); expect(native.counters.txBytes).toBeGreaterThan(262144)
    expect(firmware.snapshot().txBytes).toBe(native.counters.txBytes)
    expect(firmware.snapshot().rxBytes).toBe(native.counters.rxBytes)
    const firstDigest = firmware.snapshot().package!.packageDigest
    expect(readFileSync(resolve(directory, `active-${firstDigest}.bin`)).equals(await sourceFirmwarePayload(packages.next))).toBe(true)
    assertHandlesClosed(native)
    await native.manager.connect(); expect((await native.manager.command('VERSION')).reply).toBe('FW 1.1.0'); await native.manager.disconnect()

    await firmware.selectFile(packages.later); await firmware.start({ chunkSize: 4096 })
    await waitFor(() => firmware.snapshot().state === 'transferring' && firmware.snapshot().progress >= 40 && firmware.snapshot().progress < 100, 'partial native firmware checkpoint')
    expect(python.terminate()).toBe(true); expect((await python.exited).code).toBe(0)
    await waitFor(() => !firmware.isActive && ['interrupted', 'error'].includes(firmware.snapshot().state), 'native port loss interrupts firmware')
    assertHandlesClosed(native)
    python = await fixture(['--firmware-dir', directory]); native = session(python, 5000)
    await native.manager.connect(); expect((await native.manager.command('VERSION')).reply).toBe('FW 1.1.0'); await native.manager.disconnect()
    await firmware.resume()
    await waitFor(() => !firmware.isActive && ['completed', 'error', 'interrupted'].includes(firmware.snapshot().state), 'native resumed firmware completion', 15000)
    expect(firmware.snapshot(), firmware.snapshot().error).toMatchObject({ state: 'completed', confirmedBytes: 262144 })
    const finalDigest = firmware.snapshot().package!.packageDigest
    expect(readFileSync(resolve(directory, `active-${finalDigest}.bin`)).equals(await sourceFirmwarePayload(packages.later))).toBe(true)
    assertHandlesClosed(native)
    await native.manager.connect(); expect((await native.manager.command('VERSION')).reply).toBe('FW 1.2.0'); await native.manager.disconnect()
  })
})
