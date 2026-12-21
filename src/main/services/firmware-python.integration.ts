import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { isMainThread } from 'node:worker_threads'
import { createServer, Socket } from 'node:net'
import { startEmulator, type PythonEmulator } from '../../../scripts/python-emulator.cjs'
import { generateFirmwareFixtures, sourceFirmwarePayload } from '../../../scripts/firmware-fixture'
import { FirmwareTransferService } from './firmware-transfer'
import { TcpTransport } from './tcp-transport'
import { ExternalEmulatorService } from './external-emulator'
import { FirmwareSession, FirmwareOp, FirmwareFrameDecoder, encodeFirmwareFrame } from './firmware-session'
import { inspectFirmwarePackage } from './firmware-package'
import type { FirmwareSnapshot } from '../../shared/contracts/firmware'
import type { ConnectionConfig } from '../../shared/contracts/transport'

const evidenceRoot = resolve('test-results/firmware', `acceptance-${new Date().toISOString().replace(/[:.]/g, '-')}`)
const processes = new Set<PythonEmulator>(), services = new Set<FirmwareTransferService>(), clients = new Set<IndependentClient>()
let packages: Awaited<ReturnType<typeof generateFirmwareFixtures>>
const evidence: Record<string, unknown>[] = []
beforeAll(async () => {
  expect(isMainThread).toBe(true)
  packages = await generateFirmwareFixtures(join(evidenceRoot, 'packages'))
})
async function waitFor(condition: () => boolean, label: string, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) { if (Date.now() >= deadline) throw Error(`Timed out: ${label}`); await new Promise(resolve => setTimeout(resolve, 5)) }
}
const config = (port: number): ConnectionConfig => ({ path: `127.0.0.1:${port}`, baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs: 2000 })
async function device(directory: string, args: string[] = []) {
  const python = await startEmulator({ args: ['--firmware-dir', directory, ...args] }); processes.add(python); return python
}
function service(port: () => number, journalPath: string) {
  const value = new FirmwareTransferService({ enabled: true, createTransport: () => new TcpTransport(port()), config: () => config(port()), journalPath })
  services.add(value); return value
}
async function version(port: number) {
  const terminal = new ExternalEmulatorService()
  try { await terminal.connect({ port, timeoutMs: 2000 }); return (await terminal.command('VERSION')).reply }
  finally { await terminal.dispose() }
}
async function complete(value: FirmwareTransferService) {
  await waitFor(() => !value.isActive && ['completed', 'error', 'interrupted', 'cancelled'].includes(value.snapshot().state), 'firmware transfer terminal state')
  expect(value.snapshot(), value.snapshot().error).toMatchObject({ state: 'completed', progress: 100, confirmedBytes: 262144, totalBytes: 262144 })
  return value.snapshot()
}
async function verifyPayload(directory: string, file: string, snapshot: FirmwareSnapshot) {
  const source = await sourceFirmwarePayload(file), actual = await readFile(join(directory, `active-${snapshot.package!.packageDigest}.bin`))
  expect(actual.equals(source)).toBe(true)
  const digest = createHash('sha256').update(actual).digest('hex')
  expect(digest).toBe(snapshot.package!.sha256)
  evidence.push({ file, activePayload: join(directory, `active-${snapshot.package!.packageDigest}.bin`), bytes: actual.length, sha256: digest, version: snapshot.device?.firmwareVersion })
}
async function interruptPython(python: PythonEmulator) {
  // Deliberate fault injection only: kill exactly the independent child created
  // by this test, then observe its exit. This is not cleanup success evidence.
  processes.delete(python)
  process.kill(python.pid, 'SIGKILL')
  const result = await python.exited
  expect(result.code !== 0 || result.signal !== null).toBe(true)
}
afterEach(async context => {
  const errors: unknown[] = []
  const observations = { test: context.task.name, services: [...services].map(value => value.snapshot()), clients: [...clients].map(value => value.diagnostics()) }
  for (const value of services) try { await value.dispose() } catch (error) { errors.push(error) }
  services.clear()
  for (const value of clients) try { await value.stop() } catch (error) { errors.push(error) }
  clients.clear()
  for (const python of processes) try { expect((await python.stop()).code).toBe(0) } catch (error) { errors.push(error) }
  processes.clear()
  await mkdir(evidenceRoot, { recursive: true })
  await writeFile(join(evidenceRoot, 'evidence.json'), JSON.stringify({ runtime: process.versions, platform: process.platform, latestTest: context.task.name, files: evidence, cleanupErrors: errors.map(String) }, null, 2))
  await writeFile(join(evidenceRoot, `${context.task.name.replace(/[^a-z0-9]+/gi, '-').slice(0, 120)}.json`), JSON.stringify({ ...observations, cleanupErrors: errors.map(String) }, null, 2))
  if (errors.length) throw new AggregateError(errors, 'Firmware acceptance cleanup failed')
})

describe('real binary firmware transfer to independent persistent Python emulator', () => {
  it('1 transfers actual firmware 1.0.0 to 1.1.0 and proves the stored payload byte-for-byte', async () => {
    const directory = join(evidenceRoot, 'upgrade'), python = await device(directory), value = service(() => python.port, join(directory, 'client.json'))
    expect(await version(python.port)).toBe('FW 1.0.0')
    await value.selectFile(packages.next); await value.start({ chunkSize: 4096 })
    const result = await complete(value)
    expect(result.txBytes).toBeGreaterThan(result.totalBytes); expect(result.rxBytes).toBeGreaterThan(0)
    expect(await version(python.port)).toBe('FW 1.1.0')
    await verifyPayload(directory, packages.next, result)
  })

  it('2 kills Python around 40 percent, restarts and resumes confirmed 1.1.0 to 1.2.0 checkpoints', async () => {
    const directory = join(evidenceRoot, 'python-interruption')
    let python = await device(directory, ['--latency-ms', '12'])
    const value = service(() => python.port, join(directory, 'client.json'))
    await value.selectFile(packages.next); await value.start({ chunkSize: 4096 }); await complete(value)
    await value.selectFile(packages.later); await value.start({ chunkSize: 4096 })
    await waitFor(() => value.snapshot().state === 'transferring' && value.snapshot().progress >= 40, 'confirmed 40 percent before Python termination')
    const stoppedAt = value.snapshot().confirmedBytes
    expect(value.snapshot().progress).toBeLessThan(60)
    await interruptPython(python)
    await waitFor(() => !value.isActive && ['interrupted', 'error'].includes(value.snapshot().state), 'TCP loss reaches firmware service')
    python = await device(directory)
    expect(await version(python.port)).toBe('FW 1.1.0')
    await value.resume(); const result = await complete(value)
    expect(await version(python.port)).toBe('FW 1.2.0')
    evidence.push({ scenario: 'Python SIGKILL/restart', stoppedAt, progress: stoppedAt / 262144 * 100, completed: result.confirmedBytes })
    await verifyPayload(directory, packages.later, result)
  })

  it('3 rejects a genuinely corrupted package and preserves active firmware', async () => {
    const directory = join(evidenceRoot, 'corrupt'), python = await device(directory), value = service(() => python.port, join(directory, 'client.json'))
    await value.selectFile(packages.later); await value.start({ chunkSize: 4096 }); const active = await complete(value)
    await expect(value.selectFile(packages.corrupted)).rejects.toThrow(/integrity|digest|corrupt/i)
    expect(await version(python.port)).toBe('FW 1.2.0')
    await verifyPayload(directory, packages.later, active)
  })

  it('4 rejects incompatible real package metadata before activation', async () => {
    const directory = join(evidenceRoot, 'incompatible'), python = await device(directory), value = service(() => python.port, join(directory, 'client.json'))
    await value.selectFile(packages.later); await value.start({ chunkSize: 4096 }); const active = await complete(value)
    await value.selectFile(packages.incompatible); await value.start({ chunkSize: 4096 })
    await waitFor(() => ['error', 'interrupted'].includes(value.snapshot().state), 'incompatible package rejection')
    expect(value.snapshot().error).toMatch(/compatib|model|hardware/i)
    expect(value.snapshot().confirmedBytes).toBe(0)
    expect(await version(python.port)).toBe('FW 1.2.0')
    await verifyPayload(directory, packages.later, active)
  })

  it('5 cancels an active transfer without activation and recovers from its checkpoint', async () => {
    const directory = join(evidenceRoot, 'cancel'), python = await device(directory, ['--latency-ms', '12']), value = service(() => python.port, join(directory, 'client.json'))
    await value.selectFile(packages.next); await value.start({ chunkSize: 4096 })
    await waitFor(() => value.snapshot().state === 'transferring' && value.snapshot().progress >= 20, 'partial acknowledged transfer before cancellation')
    await value.cancel(); expect(value.snapshot().state).toBe('cancelled')
    expect(await version(python.port)).toBe('FW 1.0.0')
    expect(value.snapshot().confirmedBytes).toBeGreaterThan(0)
    await value.resume(); const result = await complete(value)
    expect(await version(python.port)).toBe('FW 1.1.0'); await verifyPayload(directory, packages.next, result)
  })

  it('6 restarts an actual separate PortScope service process and recovers its persisted journal', async () => {
    const directory = join(evidenceRoot, 'application-process-restart'), python = await device(directory, ['--latency-ms', '12'])
    const journal = join(directory, 'client.json'), first = await IndependentClient.start(python.port, journal)
    await first.request('select', { path: packages.next }); await first.request('start', { chunkSize: 4096 })
    await waitFor(() => (first.snapshot?.state === 'transferring' && first.snapshot.progress >= 40) || ['error', 'interrupted'].includes(first.snapshot?.state ?? ''), 'independent application service process confirms 40 percent')
    const before = first.snapshot!
    expect(before, before.error).toMatchObject({ state: 'transferring' })
    expect(before.progress).toBeGreaterThanOrEqual(40)
    expect(before.progress).toBeLessThan(60)
    await first.interrupt()
    expect(await version(python.port)).toBe('FW 1.0.0')
    const next = await IndependentClient.start(python.port, journal)
    expect(next.pid).not.toBe(first.pid)
    await next.request('select', { path: packages.next }); await next.request('resume')
    await waitFor(() => ['completed', 'error', 'interrupted'].includes(next.snapshot?.state ?? ''), 'restarted application process completion')
    expect(next.snapshot, next.snapshot?.error).toMatchObject({ state: 'completed', confirmedBytes: 262144 })
    expect(await version(python.port)).toBe('FW 1.1.0')
    await verifyPayload(directory, packages.next, next.snapshot!)
    evidence.push({ scenario: 'independent service process SIGKILL/restart', oldPid: first.pid, newPid: next.pid, confirmedBeforeRestart: before.confirmedBytes })
  })

  it('7 refuses to resume a different firmware file against an existing checkpoint', async () => {
    const directory = join(evidenceRoot, 'wrong-resume'), python = await device(directory, ['--latency-ms', '12']), value = service(() => python.port, join(directory, 'client.json'))
    await value.selectFile(packages.next); await value.start({ chunkSize: 4096 })
    await waitFor(() => value.snapshot().state === 'transferring' && value.snapshot().progress >= 20, 'existing package checkpoint')
    await value.cancel(); await value.selectFile(packages.later)
    await expect(value.resume()).rejects.toThrow(/different|match|package/i)
    expect(await version(python.port)).toBe('FW 1.0.0')
  })

  it('8 persists verified firmware across emulator restart and keeps text commands operational', async () => {
    const directory = join(evidenceRoot, 'persistent-version')
    let python = await device(directory)
    const value = service(() => python.port, join(directory, 'client.json'))
    await value.selectFile(packages.next); await value.start({ chunkSize: 4096 }); const result = await complete(value)
    await value.dispose(); processes.delete(python); expect((await python.stop()).code).toBe(0)
    const oldPid = python.pid; python = await device(directory); expect(python.pid).not.toBe(oldPid)
    expect(await version(python.port)).toBe('FW 1.1.0')
    const terminal = new ExternalEmulatorService()
    try {
      await terminal.connect({ port: python.port, timeoutMs: 2000 })
      expect((await terminal.command('PING')).reply).toBe('PONG')
      const command = `ECHO firmware-persisted-${randomUUID()}`
      expect((await terminal.command(command)).reply).toBe(command)
    } finally { await terminal.dispose() }
    await verifyPayload(directory, packages.next, result)
  })

  it('assembles delayed fragmented binary acknowledgements through the actual transport', async () => {
    const directory = join(evidenceRoot, 'fragmentation'), python = await device(directory, ['--latency-ms', '1', '--fragment-size', '7', '--fragment-delay-ms', '1'])
    const value = service(() => python.port, join(directory, 'client.json'))
    await value.selectFile(packages.next); await value.start({ chunkSize: 16384 }); const result = await complete(value)
    expect(await version(python.port)).toBe('FW 1.1.0'); await verifyPayload(directory, packages.next, result)
  })

  it('rejects corrupted binary chunks and handles exact duplicate chunks idempotently over the real wire', async () => {
    const directory = join(evidenceRoot, 'wire-integrity'), python = await device(directory)
    const selected = await inspectFirmwarePackage(packages.next), payload = (await sourceFirmwarePayload(packages.next)).subarray(0, 4096)
    const wire = new FirmwareSession(new TcpTransport(python.port))
    try {
      await wire.connect(config(python.port))
      const hello = await wire.request(FirmwareOp.HELLO)
      const initialization = { deviceId: hello.deviceId, packageDigest: selected.packageDigest, manifestBase64: selected.manifestBytes.toString('base64'), chunkSize: 4096, resume: false }
      expect(await wire.request(FirmwareOp.BEGIN, initialization)).toMatchObject({ offset: 0, sequence: 0 })
      const chunk = Buffer.alloc(40 + payload.length); payload.copy(chunk, 40)
      await expect(wire.request(FirmwareOp.DATA, chunk)).rejects.toThrow(/digest/i)
      expect((await wire.request(FirmwareOp.STATUS)).checkpoint).toMatchObject({ offset: 0, sequence: 0 })
      createHash('sha256').update(payload).digest().copy(chunk, 8)
      expect(await wire.request(FirmwareOp.DATA, chunk)).toMatchObject({ offset: 4096, sequence: 1 })
      expect(await wire.request(FirmwareOp.DATA, chunk)).toMatchObject({ offset: 4096, sequence: 1 })
      expect((await readFile(join(directory, 'pending.bin'))).equals(payload)).toBe(true)
      const wrongSequence = Buffer.from(chunk); wrongSequence.writeUInt32BE(2, 4)
      await expect(wire.request(FirmwareOp.DATA, wrongSequence)).rejects.toThrow(/sequence|offset/i)
      expect((await wire.request(FirmwareOp.STATUS)).checkpoint).toMatchObject({ offset: 4096, sequence: 1 })
    } finally { await wire.close() }
    expect(await version(python.port)).toBe('FW 1.0.0')
  })

  it('rejects checkpoint recovery against a different independently created emulator identity', async () => {
    const directory = join(evidenceRoot, 'wrong-device')
    let python = await device(join(directory, 'original'), ['--latency-ms', '12'])
    const value = service(() => python.port, join(directory, 'client.json'))
    await value.selectFile(packages.next); await value.start({ chunkSize: 4096 })
    await waitFor(() => value.snapshot().state === 'transferring' && value.snapshot().progress >= 20, 'original device checkpoint')
    await value.cancel()
    python = await device(join(directory, 'replacement'))
    await value.resume()
    await waitFor(() => !value.isActive && value.snapshot().state === 'interrupted', 'different live emulator identity rejected')
    expect(value.snapshot().error).toMatch(/identity/i)
    expect(await version(python.port)).toBe('FW 1.0.0')
    expect(JSON.parse(await readFile(join(directory, 'replacement/state.json'), 'utf8')).checkpoint).toBeNull()
  })

  it('recovers a journal saved before BEGIN reached Python after an actual connection interruption', async () => {
    const directory = join(evidenceRoot, 'before-begin'), python = await device(directory)
    const connections = new Set<Socket>()
    let interrupted = false
    // Transparent loopback fault proxy forwards real Python replies. It cuts
    // the wire before the first BEGIN, after the service durably saves offset 0.
    const proxy = createServer(client => {
      const upstream = new Socket(), decoder = new FirmwareFrameDecoder()
      connections.add(client); connections.add(upstream)
      const close = () => { client.destroy(); upstream.destroy(); connections.delete(client); connections.delete(upstream) }
      client.once('error', close); upstream.once('error', close); client.once('close', close); upstream.once('close', close)
      upstream.on('data', data => client.write(data))
      client.on('data', data => {
        try {
          if (typeof data === 'string') throw Error('Fault proxy requires unencoded binary socket data')
          for (const frame of decoder.push(data)) {
            if (frame.type === FirmwareOp.BEGIN) { interrupted = true; close(); return }
            upstream.write(encodeFirmwareFrame(frame.type, frame.requestId, frame.body))
          }
        } catch { close() }
      })
      upstream.connect({ host: '127.0.0.1', port: python.port })
    })
    await new Promise<void>((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve) })
    const address = proxy.address(); if (!address || typeof address === 'string') throw Error('Fault proxy missing endpoint')
    let port = address.port
    const value = service(() => port, join(directory, 'client.json'))
    try {
      await value.selectFile(packages.next); await value.start({ chunkSize: 4096 })
      await waitFor(() => !value.isActive && ['interrupted', 'error'].includes(value.snapshot().state), 'wire cut before initialization')
      expect(interrupted).toBe(true)
      expect(value.snapshot()).toMatchObject({ state: 'interrupted', canResume: true, confirmedBytes: 0 })
      expect(JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')).checkpoint).toBeNull()
      port = python.port
      await value.resume(); const result = await complete(value)
      expect(await version(python.port)).toBe('FW 1.1.0'); await verifyPayload(directory, packages.next, result)
    } finally {
      for (const socket of connections) socket.destroy()
      await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve()))
    }
  })
})

class IndependentClient {
  snapshot?: FirmwareSnapshot
  readonly pid: number
  private sequence = 0
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private ended = false
  private output = ''
  private stderr = ''
  private ready = false
  private readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    this.pid = child.pid!
    child.once('error', error => { this.stderr = String(error); this.ended = true })
    this.exited = new Promise(resolve => child.once('close', (code, signal) => {
      this.ended = true
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(Error(`Independent firmware client exited: ${code ?? signal}; ${this.stderr}`)) }
      this.pending.clear(); resolve({ code, signal })
    }))
    child.stderr.setEncoding('utf8'); child.stderr.on('data', text => { this.stderr = (this.stderr + text).slice(-8192) })
    child.stdout.setEncoding('utf8'); child.stdout.on('data', text => {
      this.output += text
      let newline: number
      while ((newline = this.output.indexOf('\n')) >= 0) {
        const line = this.output.slice(0, newline); this.output = this.output.slice(newline + 1)
        const event = JSON.parse(line) as { event: string; snapshot?: FirmwareSnapshot; id?: number; error?: string; result?: unknown }
        if (event.snapshot) this.snapshot = event.snapshot
        if (event.event === 'ready') this.ready = true
        if (event.event === 'reply' && event.id) {
          const pending = this.pending.get(event.id)
          if (pending) { this.pending.delete(event.id); clearTimeout(pending.timer); if (event.error) pending.reject(Error(event.error)); else pending.resolve(event.result) }
        }
      }
    })
    child.stdin.on('error', error => { this.stderr = (this.stderr + String(error)).slice(-8192) })
  }
  static async start(port: number, journal: string) {
    const child = spawn(process.execPath, [resolve('test-results/firmware/client-build/client.cjs'), String(port), journal], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const client = new IndependentClient(child); clients.add(client)
    await waitFor(() => client.ready || client.ended, 'independent firmware client startup')
    if (!client.ready) throw Error(`Firmware client failed: ${client.stderr}`)
    return client
  }
  request(command: string, extra: Record<string, unknown> = {}) {
    const id = ++this.sequence
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Error(`Firmware client ${command} timed out`)) }, 10000)
      this.pending.set(id, { resolve, reject, timer }); this.child.stdin.write(JSON.stringify({ id, command, ...extra }) + '\n')
    })
  }
  diagnostics() { return { pid: this.pid, ended: this.ended, snapshot: this.snapshot, stderr: this.stderr } }
  async interrupt() { clients.delete(this); this.child.kill('SIGKILL'); const result = await this.exited; expect(result.code !== 0 || result.signal !== null).toBe(true) }
  async stop() {
    if (this.ended) return
    await this.request('shutdown'); this.child.stdin.end()
    const result = await this.exited
    expect(result, this.stderr).toEqual({ code: 0, signal: null })
  }
}
