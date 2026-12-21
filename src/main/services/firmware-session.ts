import { randomInt } from 'node:crypto'
import type { ConnectionConfig, Transport } from '../../shared/contracts/transport'

export const FirmwareOp = { HELLO: 1, BEGIN: 2, DATA: 3, COMMIT: 4, STATUS: 5, CANCEL: 6, ACK: 128, ERROR: 129 } as const
const MAX_BODY = 65576
export interface FirmwareFrame { type: number; requestId: number; body: Buffer }
export function encodeFirmwareFrame(type: number, requestId: number, body: Uint8Array): Buffer {
  if (!Number.isInteger(type) || type < 1 || type > 255 || !Number.isInteger(requestId) || requestId < 1 || requestId > 0xffffffff || body.byteLength > MAX_BODY) throw Error('Invalid firmware frame')
  const header = Buffer.alloc(16); header.write('PSFW'); header[4] = 1; header[5] = type; header.writeUInt32BE(requestId, 8); header.writeUInt32BE(body.byteLength, 12)
  return Buffer.concat([header, body])
}
export class FirmwareFrameDecoder {
  private buffer = Buffer.alloc(0)
  push(data: Uint8Array): FirmwareFrame[] {
    const frames: FirmwareFrame[] = []
    // Bound each append even when many coalesced frames arrive in one callback.
    for (let start = 0; start < data.length; start += 4096) {
      this.buffer = Buffer.concat([this.buffer, data.subarray(start, start + 4096)])
      while (this.buffer.length >= 16) {
        if (this.buffer.toString('ascii', 0, 4) !== 'PSFW' || this.buffer[4] !== 1 || this.buffer.readUInt16BE(6) !== 0) throw Error('Invalid firmware frame header')
        const length = this.buffer.readUInt32BE(12)
        if (length > MAX_BODY) throw Error('Firmware frame exceeds its bound')
        if (this.buffer.length < 16 + length) break
        frames.push({ type: this.buffer[5], requestId: this.buffer.readUInt32BE(8), body: this.buffer.subarray(16, 16 + length) })
        this.buffer = this.buffer.subarray(16 + length)
      }
    }
    return frames
  }
  clear() { this.buffer = Buffer.alloc(0) }
}
class RequestTimeout extends Error {}
/** One correlated request at a time. Only idempotent requests may be retried. */
export class FirmwareSession {
  private decoder = new FirmwareFrameDecoder()
  private pending?: { id: number; resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  private unsubscribe?: () => void
  private timer?: ReturnType<typeof setTimeout>
  private closed = false
  // A fresh correlation range prevents delayed serial replies from a prior
  // connection being mistaken for the next session's first acknowledgement.
  private nextId = randomInt(1, 0x7fffffff)
  private timeoutMs = 2000
  constructor(private readonly transport: Transport, private readonly count: (direction: 'tx' | 'rx', bytes: number) => void = () => {}) {}
  async connect(config: ConnectionConfig) {
    this.timeoutMs = config.timeoutMs
    this.unsubscribe = this.transport.subscribe(event => {
      if (this.closed) return
      if (event.type === 'error' || event.type === 'state' && ['lost', 'error', 'disconnected'].includes(event.state)) { this.fail(Error(event.type === 'error' ? event.message : 'Firmware transport disconnected')); return }
      if (event.type !== 'data') return
      this.count('rx', event.data.length)
      try {
        for (const frame of this.decoder.push(event.data)) {
          if (!this.pending || frame.requestId !== this.pending.id) continue // Ignore stale correlated responses.
          if (![FirmwareOp.ACK, FirmwareOp.ERROR].includes(frame.type as 128 | 129) || frame.body.length > 16384) throw Error('Invalid firmware acknowledgement')
          const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame.body))
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid firmware reply')
          if (frame.type === FirmwareOp.ERROR) this.fail(Error(String((value as Record<string, unknown>).message ?? 'Device rejected firmware').slice(0, 512)))
          else { const pending = this.pending; this.pending = undefined; clearTimeout(this.timer); pending.resolve(value as Record<string, unknown>) }
        }
      } catch (error) { this.fail(error instanceof Error ? error : Error('Invalid firmware response')) }
    })
    try { await this.transport.connect(config) } catch (error) { await this.close(); throw error }
  }
  private fail(error: Error) { const pending = this.pending; this.pending = undefined; clearTimeout(this.timer); pending?.reject(error) }
  async request(type: number, body: Uint8Array | object = {}, retries = 2): Promise<Record<string, unknown>> {
    if (this.closed || this.transport.state !== 'connected') throw Error('Firmware transport is disconnected')
    if (this.pending) throw Error('Firmware request already pending')
    if (!Number.isInteger(retries) || retries < 0 || retries > 3) throw Error('Invalid retry limit')
    if (this.nextId === 0xffffffff) throw Error('Firmware request identifiers exhausted; reconnect')
    const id = ++this.nextId, payload = body instanceof Uint8Array ? body : Buffer.from(JSON.stringify(body)), frame = encodeFirmwareFrame(type, id, payload)
    for (let attempt = 0; ; attempt++) {
      try {
        const response = new Promise<Record<string, unknown>>((resolve, reject) => {
          this.pending = { id, resolve, reject }
        })
        void response.catch(() => {})
        let writeTimer: ReturnType<typeof setTimeout> | undefined
        try {
          // Retain the existing TCP command-write bound; framing assembles
          // these independent writes on the receiver, including large chunks.
          const writeFrame = async () => {
            for (let offset = 0; offset < frame.length; offset += 2049) {
              if (this.closed) throw Error('Firmware transfer cancelled')
              const part = frame.subarray(offset, offset + 2049)
              await this.transport.write(part)
              if (this.closed) throw Error('Firmware transfer cancelled')
              this.count('tx', part.length)
            }
          }
          await Promise.race([
            writeFrame(),
            new Promise<never>((_, reject) => { writeTimer = setTimeout(() => reject(Error('Firmware transport write timed out')), this.timeoutMs) }),
            // Cancellation/disconnection must also interrupt a stalled write.
            response.then(() => new Promise<never>(() => {}))
          ])
        } catch (error) {
          this.fail(error instanceof Error ? error : Error('Firmware write failed'))
          await this.close() // Never retry a possibly partial binary frame.
          throw error
        } finally { clearTimeout(writeTimer) }
        if (this.pending) this.timer = setTimeout(() => this.fail(new RequestTimeout('Firmware acknowledgement timed out')), this.timeoutMs)
        return await response
      } catch (error) {
        if (!(error instanceof RequestTimeout) || attempt >= retries || this.closed || this.transport.state !== 'connected') throw error
      }
    }
  }
  abort() { this.closed = true; this.fail(Error('Firmware transfer cancelled')); this.unsubscribe?.(); this.unsubscribe = undefined; this.decoder.clear() }
  async close() { this.abort(); await this.transport.disconnect() }
}
