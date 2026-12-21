import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { inspectFirmwarePackage, validateFirmwareManifest } from './firmware-package'
import { FirmwareFrameDecoder, encodeFirmwareFrame, FirmwareOp, FirmwareSession } from './firmware-session'
import { FirmwareTransferService, validateChunkSize } from './firmware-transfer'
import { replaceFirmwareCheckpoint } from './firmware-storage'
import type { ConnectionConfig, Transport, TransportEvent, ConnectionState } from '../../shared/contracts/transport'

const directories: string[] = []
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }) })
const config: ConnectionConfig = { path: '127.0.0.1:8765', baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs: 100 }
async function packageFile(change: Record<string, unknown> = {}, corrupt = false) {
  const dir = await mkdtemp(join(tmpdir(), 'portscope-firmware-unit-')); directories.push(dir)
  const payload = Buffer.from([0, 255, 10, 13, 128, 1, 2, 3])
  const manifest = { formatVersion: 1, mode: 'development-emulator', deviceModel: 'PortScope Test Device', hardware: ['1.0'], firmwareVersion: '1.1.0', payloadSize: payload.length, sha256: createHash('sha256').update(payload).digest('hex'), signature: { algorithm: 'none', keyId: null, value: null }, ...change }
  const json = Buffer.from(JSON.stringify(manifest)), header = Buffer.alloc(12); header.write('PSFWPK01'); header.writeUInt32BE(json.length, 8)
  if (corrupt) payload[0] ^= 255
  const bytes = Buffer.concat([header, json, payload]), path = join(dir, 'fixture.psfw'); await writeFile(path, bytes)
  return { dir, path, bytes }
}
describe('development firmware package validation', () => {
  it('streams binary payload verification and whole-file identity', async () => {
    const fixture = await packageFile(), selected = await inspectFirmwarePackage(fixture.path)
    expect(selected.manifest.payloadSize).toBe(8)
    expect(selected.packageDigest).toBe(createHash('sha256').update(fixture.bytes).digest('hex'))
    expect(selected.fileName).toBe('fixture.psfw')
  })
  it('rejects corrupted payloads and mismatched lengths', async () => {
    await expect(inspectFirmwarePackage((await packageFile({}, true)).path)).rejects.toThrow(/integrity/)
    await expect(inspectFirmwarePackage((await packageFile({ payloadSize: 9 })).path)).rejects.toThrow(/length/)
  })
  it('rejects production modes, fabricated signature claims and excessive sizes', async () => {
    for (const change of [{ mode: 'production' }, { signature: { algorithm: 'signed', keyId: 'fake', value: 'fake' } }, { payloadSize: 17 * 1024 * 1024 }, { firmwareVersion: '01.1.0' }, { hardware: ['../hardware/path'] }]) await expect(inspectFirmwarePackage((await packageFile(change)).path)).rejects.toThrow()
    expect(() => validateFirmwareManifest({})).toThrow()
  })
  it('rejects unsupported package magic and excessive manifest length', async () => {
    const fixture = await packageFile(); fixture.bytes[0] = 0; await writeFile(fixture.path, fixture.bytes)
    await expect(inspectFirmwarePackage(fixture.path)).rejects.toThrow(/package/)
    fixture.bytes.write('PSFWPK01'); fixture.bytes.writeUInt32BE(9000, 8); await writeFile(fixture.path, fixture.bytes)
    await expect(inspectFirmwarePackage(fixture.path)).rejects.toThrow(/manifest/)
  })
  it('bounds chunks and rejects all production operations before transport creation', async () => {
    for (const size of [0, 255, 65537, 1.5, NaN]) expect(() => validateChunkSize(size)).toThrow()
    expect(validateChunkSize(65536)).toBe(65536)
    const service = new FirmwareTransferService({ enabled: false, journalPath: 'unused', config: () => config, createTransport: () => { throw Error('must not create transport') } })
    await expect(service.selectFile('anything')).rejects.toThrow(/disabled/)
    await expect(service.start({ chunkSize: 4096 })).rejects.toThrow(/disabled/)
    expect(service.snapshot().enabled).toBe(false); await service.dispose()
  })
})
it('binary framing retains arbitrary bytes across every split and combined frames', () => {
  const one = encodeFirmwareFrame(3, 1, Buffer.from([0, 10, 255, 13])), two = encodeFirmwareFrame(128, 2, Buffer.from('{}'))
  for (let split = 0; split <= one.length; split++) {
    const decoder = new FirmwareFrameDecoder(), frames = [...decoder.push(one.subarray(0, split)), ...decoder.push(Buffer.concat([one.subarray(split), two]))]
    expect(frames).toHaveLength(2); expect(frames[0].body).toEqual(Buffer.from([0, 10, 255, 13])); expect(frames[1].requestId).toBe(2)
  }
  const oversized = Buffer.from(one); oversized.writeUInt32BE(1000000, 12)
  expect(() => new FirmwareFrameDecoder().push(oversized)).toThrow(/bound/)
})
class TestTransport implements Transport {
  state: ConnectionState = 'disconnected'
  listeners = new Set<(event: TransportEvent) => void>()
  writes: Buffer[] = []
  decoder = new FirmwareFrameDecoder()
  reply = true
  subscribe(listener: (event: TransportEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  async connect() { this.state = 'connected' as const }
  async disconnect() { this.state = 'disconnected' as const }
  async write(bytes: Uint8Array) {
    this.writes.push(Buffer.from(bytes))
    for (const frame of this.decoder.push(bytes)) if (this.reply) for (const listener of this.listeners) listener({ type: 'data', data: encodeFirmwareFrame(128, frame.requestId, Buffer.from('{"offset":0,"sequence":0}')) })
  }
}
it('bounded native writes carry large frames and clean subscriptions on close', async () => {
  const transport = new TestTransport(), counts = { tx: 0, rx: 0 }, session = new FirmwareSession(transport, (direction, bytes) => { counts[direction] += bytes })
  await session.connect(config)
  expect(await session.request(FirmwareOp.DATA, Buffer.alloc(65576))).toMatchObject({ offset: 0 })
  expect(transport.writes.every(chunk => chunk.length <= 2049)).toBe(true)
  expect(counts.tx).toBe(65592); expect(counts.rx).toBeGreaterThan(16)
  await session.close(); expect(transport.listeners.size).toBe(0)
})
it('bounds retries, prevents concurrent requests and cancels pending responses', async () => {
  const transport = new TestTransport(); transport.reply = false
  const session = new FirmwareSession(transport); await session.connect(config)
  const pending = session.request(FirmwareOp.HELLO, {}, 1)
  await expect(session.request(FirmwareOp.HELLO)).rejects.toThrow(/pending/)
  await expect(pending).rejects.toThrow(/timed out/); expect(transport.writes).toHaveLength(2)
  const next = session.request(FirmwareOp.HELLO), rejected = expect(next).rejects.toThrow(/cancelled/)
  await session.close(); await rejected; expect(transport.listeners.size).toBe(0)
})
it('times out a blocked native write without retrying a partially sent frame', async () => {
  const transport = new TestTransport()
  transport.write = async bytes => { transport.writes.push(Buffer.from(bytes)); await new Promise<void>(() => {}) }
  const session = new FirmwareSession(transport); await session.connect(config)
  await expect(session.request(FirmwareOp.DATA, Buffer.alloc(4096))).rejects.toThrow(/write timed out/)
  expect(transport.writes).toHaveLength(1)
  expect(transport.state).toBe('disconnected'); expect(transport.listeners.size).toBe(0)
})
it('ignores late acknowledgements from an earlier session on the same transport', async () => {
  const transport = new TestTransport(), first = new FirmwareSession(transport)
  await first.connect(config); await first.request(FirmwareOp.HELLO)
  const oldId = transport.writes[0].readUInt32BE(8); await first.close()
  transport.reply = false
  const second = new FirmwareSession(transport); await second.connect(config)
  const pending = second.request(FirmwareOp.HELLO)
  const newId = transport.writes.at(-1)!.readUInt32BE(8)
  expect(newId).not.toBe(oldId)
  for (const listener of transport.listeners) listener({ type: 'data', data: encodeFirmwareFrame(128, oldId, Buffer.from('{"stale":true}')) })
  for (const listener of transport.listeners) listener({ type: 'data', data: encodeFirmwareFrame(128, newId, Buffer.from('{"current":true}')) })
  expect(await pending).toEqual({ current: true }); await second.close()
})
it.each(['EPERM', 'EACCES', 'EBUSY'])('retries temporary Windows checkpoint replacement %s within a fixed bound', async code => {
  let attempts = 0
  const delays: number[] = []
  await replaceFirmwareCheckpoint('new', 'old', { platform: 'win32', replace: async () => {
    if (++attempts < 3) throw Object.assign(Error('Windows file sharing collision'), { code })
  }, wait: async milliseconds => { delays.push(milliseconds) } })
  expect(attempts).toBe(3); expect(delays).toEqual([10, 20])
})
it('propagates persistent checkpoint failure without unbounded retries or deleting the old checkpoint', async () => {
  let attempts = 0
  const delays: number[] = [], failure = Object.assign(Error('Persistent access denial'), { code: 'EPERM' })
  await expect(replaceFirmwareCheckpoint('new', 'old', { platform: 'win32', replace: async () => { attempts++; throw failure }, wait: async milliseconds => { delays.push(milliseconds) } })).rejects.toBe(failure)
  expect(attempts).toBe(6); expect(delays).toEqual([10, 20, 40, 80, 160])
})
it.each([['linux', 'EPERM'], ['win32', 'ENOENT']] as const)('does not retry unrelated replacement failure on %s', async (platform, code) => {
  let attempts = 0
  await expect(replaceFirmwareCheckpoint('new', 'old', { platform, replace: async () => { attempts++; throw Object.assign(Error('Unrelated failure'), { code }) }, wait: async () => { throw Error('Must not wait') } })).rejects.toThrow('Unrelated failure')
  expect(attempts).toBe(1)
})
