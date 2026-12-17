import type { ConnectionConfig, ConnectionState, Transport, TransportEvent } from '../../shared/contracts/transport'
import { validateConfig } from '../../shared/contracts/transport'

// Factory injection is mandatory. Production never constructs this adapter.
export interface SerialHandle {
  open(callback: (error?: Error | null) => void): void
  write(data: Uint8Array, callback: (error?: Error | null) => void): void
  close(callback: (error?: Error | null) => void): void
  on(event: 'data' | 'error' | 'close', listener: (...args: never[]) => void): void
  removeListener(event: 'data' | 'error' | 'close', listener: (...args: never[]) => void): void
}
export type SerialFactory = (config: ConnectionConfig) => SerialHandle
export class InjectedSerialTransport implements Transport {
  state: ConnectionState = 'disconnected'
  private handle?: SerialHandle
  private generation = 0
  private listeners = new Set<(event: TransportEvent) => void>()
  private readonly onData = ((data: Uint8Array) => { if (this.state === 'connected') this.emit({ type: 'data', data: new Uint8Array(data) }) }) as (...args: never[]) => void
  private readonly onError = ((error: Error) => { if (this.state === 'connected' || this.state === 'connecting') { this.state = 'error'; this.emit({ type: 'error', message: error.message }) } }) as (...args: never[]) => void
  private readonly onClose = (() => { if (this.state === 'connected' || this.state === 'connecting') { this.state = 'lost'; this.emit({ type: 'state', state: 'lost' }) } }) as (...args: never[]) => void
  constructor(private readonly factory: SerialFactory) {}
  subscribe(listener: (event: TransportEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private emit(event: TransportEvent) { for (const listener of this.listeners) listener(event) }
  async connect(config: ConnectionConfig): Promise<void> {
    if (this.state !== 'disconnected') throw Error('Connection already active')
    const errors = validateConfig(config); if (errors.length) throw Error(errors.join('; '))
    const generation = ++this.generation; this.state = 'connecting'
    let handle: SerialHandle
    try { handle = this.factory(config); this.handle = handle; handle.on('data', this.onData); handle.on('error', this.onError); handle.on('close', this.onClose)
      await new Promise<void>((resolve, reject) => handle.open(error => error ? reject(error) : resolve()))
      if (generation !== this.generation) { await new Promise<void>(resolve => handle.close(() => resolve())); throw Error('Connection cancelled') }
      if (this.state !== 'connecting') throw Error('Connection interrupted')
      this.state = 'connected'; this.emit({ type: 'state', state: 'connected' })
    } catch (error) { if (generation === this.generation) { this.detach(); this.state = 'error' }; throw error }
  }
  async write(data: Uint8Array): Promise<void> {
    if (this.state !== 'connected' || !this.handle) throw Error('Not connected')
    const handle = this.handle
    await new Promise<void>((resolve, reject) => handle.write(data, error => error ? reject(error) : resolve()))
  }
  async disconnect(): Promise<void> {
    ++this.generation; const handle = this.handle; this.detach(); this.state = 'disconnecting'
    if (handle) await new Promise<void>((resolve, reject) => handle.close(error => error ? reject(error) : resolve()))
    this.state = 'disconnected'; this.emit({ type: 'state', state: 'disconnected' })
  }
  private detach() { const handle = this.handle; if (!handle) return; handle.removeListener('data', this.onData); handle.removeListener('error', this.onError); handle.removeListener('close', this.onClose); this.handle = undefined }
}
