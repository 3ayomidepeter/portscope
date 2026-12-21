import type { ConnectionConfig, ConnectionState, Transport, TransportEvent } from '../../shared/contracts/transport'
import { validateConfig } from '../../shared/contracts/transport'

// Factory injection is mandatory. Production never supplies a native factory.
export interface SerialHandle {
  readonly isOpen?: boolean
  open(callback: (error?: Error | null) => void): void
  write(data: Uint8Array, callback: (error?: Error | null) => void): void
  close(callback: (error?: Error | null) => void): void
  on(event: 'data' | 'error' | 'close', listener: (...args: never[]) => void): void
  removeListener(event: 'data' | 'error' | 'close', listener: (...args: never[]) => void): void
}
export type SerialFactory = (config: ConnectionConfig) => SerialHandle
export interface SerialTransportOptions { onBytes?: (direction: 'tx' | 'rx', count: number) => void }
interface Session {
  handle: SerialHandle
  opened: boolean
  opening: Promise<void>
  cancelOpen?: (error: Error) => void
  pending: Set<(error: Error) => void>
  detach: () => void
  closing?: Promise<void>
}

export class InjectedSerialTransport implements Transport {
  state: ConnectionState = 'disconnected'
  private session?: Session
  private closing?: Promise<void>
  private readonly listeners = new Set<(event: TransportEvent) => void>()
  constructor(private readonly factory: SerialFactory, private readonly options: SerialTransportOptions = {}) {}
  subscribe(listener: (event: TransportEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private emit(event: TransportEvent) { for (const listener of this.listeners) listener(event) }
  private transition(state: ConnectionState) { this.state = state; this.emit({ type: 'state', state }) }

  async connect(config: ConnectionConfig): Promise<void> {
    if (this.state !== 'disconnected') throw Error('Connection already active')
    const errors = validateConfig(config); if (errors.length) throw Error(errors.join('; '))
    this.transition('connecting')
    let session: Session | undefined
    try {
      const handle = this.factory(config)
      let opened!: () => void
      session = { handle, opened: false, opening: new Promise<void>(resolve => { opened = resolve }), pending: new Set(), detach: () => {} }
      const current = session
      this.session = current
      const isCurrent = () => this.session === current
      const onData = ((data: Uint8Array) => {
        if (isCurrent() && this.state === 'connected') {
          this.options.onBytes?.('rx', data.byteLength)
          this.emit({ type: 'data', data: new Uint8Array(data) })
        }
      }) as (...args: never[]) => void
      const onError = ((error: Error) => {
        if (!isCurrent() || !['connecting', 'connected'].includes(this.state)) return
        current.cancelOpen?.(error)
        for (const reject of current.pending) reject(error)
        this.transition('error'); this.emit({ type: 'error', message: error.message })
      }) as (...args: never[]) => void
      const onClose = (() => {
        current.opened = false
        if (isCurrent() && ['connecting', 'connected'].includes(this.state)) {
          const error = Error('Serial connection closed')
          current.cancelOpen?.(error)
          for (const reject of current.pending) reject(error)
          this.transition('lost')
        }
      }) as (...args: never[]) => void
      current.detach = () => { handle.removeListener('data', onData); handle.removeListener('error', onError); handle.removeListener('close', onClose) }
      handle.on('data', onData); handle.on('error', onError); handle.on('close', onClose)
      await new Promise<void>((resolve, reject) => {
        current.cancelOpen = reject
        try {
          handle.open(error => {
            current.opened = !error; opened()
            if (error) reject(error)
            else if (!isCurrent() || this.state !== 'connecting') reject(Error('Connection cancelled'))
            else resolve()
          })
        } catch (error) { opened(); reject(error) }
      })
      current.cancelOpen = undefined
      if (!isCurrent() || (this.state as ConnectionState) !== 'connecting') throw Error('Connection cancelled')
      this.transition('connected')
    } catch (error) {
      if (session && this.session === session) {
        this.session = undefined
        if ((this.state as ConnectionState) === 'connecting') this.transition('error')
        await this.closeSession(session)
      } else if (!session && (this.state as ConnectionState) === 'connecting') this.transition('error')
      throw error
    }
  }

  async write(data: Uint8Array): Promise<void> {
    const session = this.session
    if (this.state !== 'connected' || !session) throw Error('Not connected')
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const fail = (error: Error) => { if (settled) return; settled = true; session.pending.delete(fail); reject(error) }
      session.pending.add(fail)
      try {
        session.handle.write(data, error => {
          if (error) { fail(error); return }
          if (settled) return
          if (this.session !== session || this.state !== 'connected') { fail(Error('Serial write cancelled')); return }
          settled = true; session.pending.delete(fail)
          // Accepted by the native write callback, including protocol delimiters.
          this.options.onBytes?.('tx', data.byteLength); resolve()
        })
      } catch (error) { fail(error instanceof Error ? error : Error('Serial write failed')) }
    })
  }

  async disconnect(): Promise<void> {
    if (this.closing) return this.closing
    const session = this.session
    this.session = undefined
    if (!session && this.state === 'disconnected') return
    this.transition('disconnecting')
    session?.cancelOpen?.(Error('Connection cancelled'))
    for (const reject of session?.pending ?? []) reject(Error('Serial write cancelled'))
    const closing = (async () => {
      try { if (session) await this.closeSession(session); this.transition('disconnected') }
      catch (error) { this.transition('error'); throw error }
    })()
    this.closing = closing.finally(() => { this.closing = undefined })
    return this.closing
  }

  private closeSession(session: Session): Promise<void> {
    if (session.closing) return session.closing
    session.closing = (async () => {
      // A native open cannot be cancelled mid-syscall. Keep the handle owned
      // until its callback settles, then close a late successful open as well.
      await session.opening
      try {
        if (session.opened && session.handle.isOpen !== false) {
          await new Promise<void>((resolve, reject) => session.handle.close(error => error ? reject(error) : resolve()))
        }
      } finally { session.opened = false; session.detach(); session.pending.clear(); session.cancelOpen = undefined }
    })()
    return session.closing
  }
}
