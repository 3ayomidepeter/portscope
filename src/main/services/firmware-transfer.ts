import { createHash } from 'node:crypto'
import { open, mkdir, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { FirmwareDeviceInfo, FirmwareSnapshot } from '../../shared/contracts/firmware'
import type { ConnectionConfig, Transport } from '../../shared/contracts/transport'
import { inspectFirmwarePackage, readExact, type FirmwarePackage } from './firmware-package'
import { FirmwareSession, FirmwareOp } from './firmware-session'
import { replaceFirmwareCheckpoint } from './firmware-storage'

interface Journal { format: 1; deviceId: string; packageDigest: string; chunkSize: number; confirmedBytes: number }
export interface FirmwareTransferOptions { enabled: boolean; createTransport: () => Transport; config: () => ConnectionConfig; journalPath: string }
const digest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const identity = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(value)
export function validateChunkSize(value: unknown): number { if (!Number.isInteger(value) || (value as number) < 256 || (value as number) > 65536) throw Error('Chunk size must be an integer from 256 to 65536 bytes'); return value as number }
export class FirmwareTransferService {
  private value: FirmwareSnapshot
  private selected?: FirmwarePackage
  private journal?: Journal
  private operation?: Promise<void>
  private selecting = false
  private selectionDone?: Promise<void>
  private session?: FirmwareSession
  private cancelled = false
  private interruption?: string
  private disposed = false
  private disposal?: Promise<void>
  private readonly listeners = new Set<(snapshot: FirmwareSnapshot) => void>()
  constructor(private readonly options: FirmwareTransferOptions) {
    this.value = { revision: 0, enabled: options.enabled, state: 'idle', confirmedBytes: 0, totalBytes: 0, txBytes: 0, rxBytes: 0, bytesPerSecond: 0, etaSeconds: null, progress: 0, canResume: false, events: [] }
    if (options.enabled && existsSync(options.journalPath)) {
      try {
        if (statSync(options.journalPath).size > 4096) throw Error('Recovery journal exceeds its bound')
        const saved = JSON.parse(readFileSync(options.journalPath, 'utf8')) as Journal
        if (saved.format !== 1 || !identity(saved.deviceId) || !digest(saved.packageDigest) || validateChunkSize(saved.chunkSize) !== saved.chunkSize || !Number.isSafeInteger(saved.confirmedBytes) || saved.confirmedBytes < 0 || saved.confirmedBytes > 16 * 1024 * 1024) throw Error('Invalid recovery journal')
        this.journal = saved; this.value.state = 'interrupted'; this.value.canResume = true; this.value.confirmedBytes = saved.confirmedBytes
        this.event('Recovery checkpoint found. Reconnect the same emulator and reselect the same package, then Resume.')
      } catch { this.value.state = 'error'; this.value.error = 'Recovery journal is invalid. Preserve it for diagnosis; no automatic transfer will start.' }
    }
  }
  get isActive() { return !!this.operation || this.selecting }
  snapshot(): FirmwareSnapshot { return structuredClone(this.value) }
  subscribe(listener: (snapshot: FirmwareSnapshot) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private publish() { if (this.disposed) return; this.value.revision++; for (const listener of this.listeners) listener(this.snapshot()) }
  private event(message: string) { this.value.events.push({ time: new Date().toISOString(), message }); this.value.events = this.value.events.slice(-100); this.publish() }
  private available() { if (this.disposed) throw Error('Firmware service disposed'); if (!this.options.enabled) throw Error('Firmware transfers are disabled: production requires trusted signatures and an approved device protocol') }
  private idle() { this.available(); if (this.isActive) throw Error('Firmware operation already active') }
  async selectFile(file: string): Promise<FirmwareSnapshot> {
    this.idle(); this.selecting = true
    let finishSelection!: () => void
    this.selectionDone = new Promise<void>(resolve => { finishSelection = resolve })
    try {
      this.selected = undefined; delete this.value.package; delete this.value.error
      const selected = await inspectFirmwarePackage(file)
      if (this.disposed) throw Error('Firmware service disposed')
      this.selected = selected
      const m = selected.manifest
      this.value.package = { fileName: selected.fileName, formatVersion: m.formatVersion, deviceModel: m.deviceModel, hardware: m.hardware, firmwareVersion: m.firmwareVersion, payloadSize: m.payloadSize, sha256: m.sha256, packageDigest: selected.packageDigest, integrity: 'verified', signature: 'unsigned-development' }
      this.value.totalBytes = m.payloadSize; this.value.state = this.journal ? 'interrupted' : 'ready'
      this.value.confirmedBytes = this.journal?.packageDigest === selected.packageDigest ? this.journal.confirmedBytes : 0; this.value.progress = this.value.confirmedBytes / m.payloadSize * 100
      this.value.txBytes = 0; this.value.rxBytes = 0; this.value.bytesPerSecond = 0; this.value.etaSeconds = null
      this.value.compatibility = m.deviceModel === 'PortScope Test Device' && m.hardware.includes('1.0') ? 'Awaiting live emulator compatibility check' : 'Incompatible with the controlled emulator'
      this.event('Development package integrity verified. SHA-256 is not proof of publisher authenticity.')
    } catch (error) { this.value.state = 'error'; this.value.error = error instanceof Error ? error.message : 'Package selection failed'; this.event(this.value.error); throw error }
    finally { this.selecting = false; finishSelection(); this.selectionDone = undefined }
    return this.snapshot()
  }
  async start(options: { chunkSize: number } = { chunkSize: 4096 }): Promise<FirmwareSnapshot> {
    this.idle(); validateChunkSize(options.chunkSize)
    if (this.journal) throw Error('An incomplete transfer exists. Reselect its exact package and Resume.')
    return this.launch(false, options.chunkSize)
  }
  async resume(): Promise<FirmwareSnapshot> {
    this.idle()
    if (!this.journal) throw Error('No saved transfer to resume')
    if (!this.selected || this.selected.packageDigest !== this.journal.packageDigest) throw Error('Resume requires the same firmware package digest')
    return this.launch(true, this.journal.chunkSize)
  }
  private launch(resume: boolean, chunkSize: number): FirmwareSnapshot {
    if (!this.selected) throw Error('Select a verified development firmware package first')
    this.options.config() // Main checks the connected emulator before background work starts.
    this.cancelled = false; this.interruption = undefined; delete this.value.error; this.value.state = 'connecting'; this.value.txBytes = 0; this.value.rxBytes = 0; this.value.bytesPerSecond = 0; this.value.etaSeconds = null
    this.value.confirmedBytes = resume ? this.journal?.confirmedBytes ?? 0 : 0; this.value.progress = this.value.confirmedBytes / this.selected.manifest.payloadSize * 100
    this.operation = this.transfer(this.selected, resume, chunkSize).catch(error => {
      const userCancelled = this.cancelled && !this.interruption
      this.value.state = userCancelled ? 'cancelled' : this.journal ? 'interrupted' : 'error'
      this.value.error = userCancelled ? undefined : this.interruption ?? (error instanceof Error ? error.message : 'Firmware transfer failed')
      this.value.canResume = !!this.journal
      this.event(userCancelled ? 'Transfer cancelled. Durable device checkpoint retained; resume requires the same package.' : `Transfer stopped: ${this.value.error}. The previously active firmware is preserved unless commit already succeeded; Resume reconciles device state.`)
    }).finally(() => { this.operation = undefined; this.session = undefined; this.publish() })
    this.publish(); return this.snapshot()
  }
  private async saveJournal(journal: Journal) {
    const next = { ...journal }
    await mkdir(dirname(this.options.journalPath), { recursive: true })
    const handle = await open(`${this.options.journalPath}.tmp`, 'w', 0o600)
    try { await handle.writeFile(JSON.stringify(next)); await handle.sync() } finally { await handle.close() }
    await replaceFirmwareCheckpoint(`${this.options.journalPath}.tmp`, this.options.journalPath)
    this.journal = next; this.value.canResume = true
  }
  private readDevice(value: Record<string, unknown>): FirmwareDeviceInfo {
    if (value.mode !== 'development-emulator' || !identity(value.deviceId) || typeof value.deviceModel !== 'string' || value.deviceModel.length > 128 || typeof value.hardwareRevision !== 'string' || value.hardwareRevision.length > 32 || typeof value.firmwareVersion !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value.firmwareVersion)) throw Error('Endpoint is not the controlled development firmware emulator')
    return { deviceId: value.deviceId, deviceModel: value.deviceModel, hardwareRevision: value.hardwareRevision, firmwareVersion: value.firmwareVersion }
  }
  private checkpoint(value: unknown, total: number, chunkSize: number): { offset: number; sequence: number } {
    if (!value || typeof value !== 'object') throw Error('Invalid device checkpoint')
    const c = value as Record<string, unknown>
    if (!Number.isSafeInteger(c.offset) || (c.offset as number) < 0 || (c.offset as number) > total || ((c.offset as number) !== total && (c.offset as number) % chunkSize !== 0) || c.sequence !== Math.ceil((c.offset as number) / chunkSize)) throw Error('Invalid confirmed offset or sequence')
    return { offset: c.offset as number, sequence: c.sequence as number }
  }
  private async transfer(selected: FirmwarePackage, resume: boolean, chunkSize: number) {
    // Detect replacement between selection and transfer. The final device digest
    // also rejects modifications during streaming, before activation.
    const verified = await inspectFirmwarePackage(selected.path)
    if (verified.packageDigest !== selected.packageDigest) throw Error('Firmware file changed after selection')
    if (this.cancelled) throw Error('Transfer cancelled')
    const session = new FirmwareSession(this.options.createTransport(), (direction, bytes) => { this.value[direction === 'tx' ? 'txBytes' : 'rxBytes'] += bytes })
    this.session = session
    try {
      await session.connect(this.options.config())
      if (this.cancelled) throw Error('Transfer cancelled')
      const hello = await session.request(FirmwareOp.HELLO), device = this.readDevice(hello)
      this.value.device = device
      const m = selected.manifest
      if (m.deviceModel !== device.deviceModel || !m.hardware.includes(device.hardwareRevision)) { this.value.compatibility = 'Incompatible'; throw Error('Firmware package is incompatible with this emulator') }
      this.value.compatibility = 'Compatible with the connected development emulator'
      if (resume && this.journal?.deviceId !== device.deviceId) throw Error('Emulator identity changed; refusing checkpoint recovery')
      if (resume && hello.checkpoint === null && hello.activePackageDigest === selected.packageDigest && hello.activeSha256 === m.sha256 && device.firmwareVersion === m.firmwareVersion) { await this.completed(m.firmwareVersion); return }
      const beginFresh = resume && hello.checkpoint === null && this.journal?.confirmedBytes === 0
      if (resume && !beginFresh) {
        const c = hello.checkpoint as Record<string, unknown> | null
        if (!c || c.packageDigest !== selected.packageDigest || c.chunkSize !== chunkSize) throw Error('Device checkpoint belongs to a different firmware package or chunk configuration')
        const confirmed = this.checkpoint(c, m.payloadSize, chunkSize)
        if (confirmed.offset < (this.journal?.confirmedBytes ?? 0)) throw Error('Device checkpoint regressed below an acknowledged offset')
      } else if (hello.checkpoint) throw Error('Emulator has an incomplete transfer. Recover its matching PortScope journal and package.')
      await this.saveJournal({ format: 1, deviceId: device.deviceId, packageDigest: selected.packageDigest, chunkSize, confirmedBytes: this.journal?.confirmedBytes ?? 0 })
      const begin = await session.request(FirmwareOp.BEGIN, { deviceId: device.deviceId, packageDigest: selected.packageDigest, manifestBase64: selected.manifestBytes.toString('base64'), chunkSize, resume: resume && !beginFresh })
      let { offset, sequence } = this.checkpoint(begin, m.payloadSize, chunkSize)
      this.value.confirmedBytes = offset; this.value.totalBytes = m.payloadSize; this.value.progress = offset / m.payloadSize * 100
      await this.saveJournal({ ...this.journal!, confirmedBytes: offset })
      this.value.state = 'transferring'; this.event(resume ? `Resuming from ${offset} device-confirmed bytes.` : 'Binary transfer started; only durable acknowledgements advance progress.')
      const initial = offset, started = Date.now(), handle = await open(selected.path, 'r')
      try {
        while (offset < m.payloadSize) {
          if (this.cancelled) throw Error('Transfer cancelled')
          const data = await readExact(handle, Math.min(chunkSize, m.payloadSize - offset), selected.payloadOffset + offset)
          const body = Buffer.alloc(40 + data.length); body.writeUInt32BE(offset); body.writeUInt32BE(sequence, 4); createHash('sha256').update(data).digest().copy(body, 8); data.copy(body, 40)
          const ack = this.checkpoint(await session.request(FirmwareOp.DATA, body), m.payloadSize, chunkSize)
          if (ack.offset !== offset + data.length || ack.sequence !== sequence + 1) throw Error('Unexpected chunk acknowledgement')
          offset = ack.offset; sequence = ack.sequence
          await this.saveJournal({ ...this.journal!, confirmedBytes: offset })
          this.value.confirmedBytes = offset; this.value.progress = offset / m.payloadSize * 100
          this.value.bytesPerSecond = (offset - initial) / Math.max(0.001, (Date.now() - started) / 1000)
          this.value.etaSeconds = this.value.bytesPerSecond ? (m.payloadSize - offset) / this.value.bytesPerSecond : null
          this.publish()
        }
      } finally { await handle.close() }
      if (this.cancelled) throw Error('Transfer cancelled')
      this.value.state = 'verifying'; this.event('Verifying the complete payload and package before simulated activation.')
      const result = await session.request(FirmwareOp.COMMIT, { deviceId: device.deviceId, packageDigest: selected.packageDigest })
      if (result.firmwareVersion !== m.firmwareVersion || result.sha256 !== m.sha256) throw Error('Invalid firmware activation acknowledgement')
      await this.completed(m.firmwareVersion)
    } finally { await session.close() }
  }
  private async completed(version: string) {
    await unlink(this.options.journalPath).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error })
    this.journal = undefined; this.value.canResume = false; this.value.state = 'completed'; this.value.confirmedBytes = this.value.totalBytes; this.value.progress = 100; this.value.etaSeconds = 0
    if (this.value.device) this.value.device.firmwareVersion = version
    this.event(`Emulator verified and activated firmware ${version}. Payload remains inert data.`)
  }
  async cancel(): Promise<FirmwareSnapshot> { this.available(); this.cancelled = true; this.session?.abort(); await this.session?.close(); await this.operation; return this.snapshot() }
  async interrupt(reason: string): Promise<void> { if (this.disposed || !this.operation) return; this.interruption = reason.slice(0, 256); await this.cancel() }
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.disposed = true; this.cancelled = true; this.session?.abort()
    this.disposal = (async () => { try { await this.session?.close(); await this.operation; await this.selectionDone } finally { this.listeners.clear() } })()
    return this.disposal
  }
}
