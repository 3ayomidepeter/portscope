import type { Transport } from '../../shared/contracts/transport'

// Shared production and test single-flight line framing. After timeout
// the stream must be re-established because an uncorrelated late reply is unsafe.
export class LineSession {
  private buffer = ''
  private decoder = new TextDecoder('utf-8', { fatal: true })
  private receivedBytes = 0
  private pending?: { resolve: (value: string) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  private stale = false
  private readonly unsubscribe: () => void
  constructor(private readonly transport: Transport, private readonly maxBuffer = 8192, private readonly lineEnding = '\n') {
    this.unsubscribe = transport.subscribe(event => {
      if (event.type === 'data') this.receive(event.data)
      else if (event.type === 'state' && ['lost', 'disconnected', 'error'].includes(event.state)) { this.stale = true; this.buffer = ''; this.rejectPending('Connection closed') }
      else if (event.type === 'error') { this.stale = true; this.buffer = ''; this.rejectPending(event.message) }
    })
  }
  async request(command: string, timeoutMs: number): Promise<string> {
    if (this.pending) throw Error('Request already pending')
    if (this.stale) throw Error('Reconnect required after timeout')
    if (this.transport.state !== 'connected') throw Error('Not connected')
    if (!command || /[\x00-\x1f\x7f]/.test(command) || command.length > 512 || new TextEncoder().encode(command).length > 2048 || !Number.isInteger(timeoutMs) || timeoutMs < 1) throw Error('Invalid request')
    this.receivedBytes = 0
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending = undefined; this.stale = true; this.buffer = ''; reject(Error('Request timed out')) }, timeoutMs)
      const request = { resolve, reject, timer }
      this.pending = request
      this.transport.write(new TextEncoder().encode(command + this.lineEnding)).catch(error => { if (this.pending === request) this.rejectPending(error instanceof Error ? error.message : 'Write failed') })
    })
  }
  private receive(chunk: Uint8Array) {
    if (this.stale || !this.pending) return
    this.receivedBytes += chunk.byteLength
    if (this.receivedBytes > this.maxBuffer) { this.stale = true; this.buffer = ''; this.rejectPending('Reply too large'); return }
    try { this.buffer += this.decoder.decode(chunk, { stream: true }) } catch { this.stale = true; this.buffer = ''; this.rejectPending('Invalid UTF-8 response'); return }
    let end: number
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, end).replace(/\r$/, '')
      this.buffer = this.buffer.slice(end + 1)
      const pending = this.pending
      if (pending) { this.pending = undefined; clearTimeout(pending.timer); this.buffer = ''; this.decoder = new TextDecoder('utf-8', { fatal: true }); pending.resolve(line); return }
    }
  }
  private rejectPending(message: string) { const pending = this.pending; if (pending) { this.pending = undefined; clearTimeout(pending.timer); pending.reject(Error(message)) } }
  dispose() { this.unsubscribe(); this.rejectPending('Session closed'); this.buffer = ''; this.stale = true }
}
