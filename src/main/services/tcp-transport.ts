import { Socket } from 'node:net'
import type { ConnectionConfig, ConnectionState, Transport, TransportEvent } from '../../shared/contracts/transport'

export interface TcpTransportOptions {
  createSocket?: () => Socket
  onBytes?: (direction: 'tx' | 'rx', count: number) => void
}

/** Local emulator only. Neither a hostname nor a remote address is accepted. */
export class TcpTransport implements Transport {
  state: ConnectionState = 'disconnected'
  private socket?: Socket
  private readonly listeners = new Set<(event: TransportEvent) => void>()
  private closing?: Promise<void>
  private cancelOpen?: (error: Error) => void
  private readonly writes = new Set<(error: Error) => void>()
  private writePending = false

  constructor(private readonly port: number, private readonly options: TcpTransportOptions = {}) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid localhost port')
  }
  subscribe(listener: (event: TransportEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private emit(event: TransportEvent) { for (const listener of this.listeners) listener(event) }
  private transition(state: ConnectionState) { this.state = state; this.emit({ type: 'state', state }) }

  async connect(config: ConnectionConfig): Promise<void> {
    if (this.socket || ['connecting', 'connected', 'disconnecting'].includes(this.state)) throw Error('Connection already active')
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 60000 || config.lineEnding !== 'lf' || config.path !== `127.0.0.1:${this.port}`) throw Error('Invalid localhost connection configuration')
    const socket = (this.options.createSocket ?? (() => new Socket()))()
    this.socket = socket
    this.transition('connecting')
    let finishClose!: () => void
    this.closing = new Promise<void>(resolve => { finishClose = resolve })
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.cancelOpen = undefined
        if (error) reject(error); else resolve()
      }
      this.cancelOpen = error => finish(error)
      const fail = (error: Error) => {
        if (this.socket !== socket || this.state === 'disconnecting') return
        finish(error)
        this.transition('error')
        this.emit({ type: 'error', message: error.message })
        socket.destroy()
      }
      const onConnect = () => {
        if (this.socket !== socket || this.state !== 'connecting') return
        socket.setNoDelay(true)
        this.transition('connected')
        finish()
      }
      const onData = (data: Buffer) => {
        if (this.socket !== socket || this.state !== 'connected') return
        this.options.onBytes?.('rx', data.byteLength)
        this.emit({ type: 'data', data: new Uint8Array(data) })
      }
      const onClose = () => {
        finish(Error('Connection closed'))
        for (const rejectWrite of this.writes) rejectWrite(Error('Connection closed'))
        this.writes.clear()
        this.writePending = false
        socket.off('connect', onConnect); socket.off('data', onData); socket.off('error', fail); socket.off('close', onClose)
        if (this.socket === socket) {
          this.socket = undefined
          if (this.state === 'connecting' || this.state === 'connected') this.transition('lost')
          else if (this.state === 'disconnecting') this.transition('disconnected')
        }
        finishClose()
      }
      const timer = setTimeout(() => fail(Error('Connection timed out')), config.timeoutMs)
      socket.on('connect', onConnect); socket.on('data', onData); socket.on('error', fail); socket.on('close', onClose)
      try { socket.connect({ host: '127.0.0.1', port: this.port }) } catch (error) { fail(error instanceof Error ? error : Error('Connection failed')) }
    })
  }

  async write(data: Uint8Array): Promise<void> {
    const socket = this.socket
    if (!socket || socket.destroyed || this.state !== 'connected') throw Error('Not connected')
    if (this.writePending) throw Error('Write already pending')
    if (!data.byteLength || data.byteLength > 2049) throw Error('Invalid command size')
    this.writePending = true
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const fail = (error: Error) => finish(error)
      const finish = (error?: Error | null) => {
        if (settled) return
        settled = true; this.writes.delete(fail); this.writePending = false
        if (error) reject(error)
        else { this.options.onBytes?.('tx', data.byteLength); resolve() }
      }
      this.writes.add(fail)
      try { socket.write(Buffer.from(data), finish) } catch (error) { finish(error instanceof Error ? error : Error('Write failed')) }
    })
  }

  async disconnect(): Promise<void> {
    const socket = this.socket
    if (!socket) { if (this.state !== 'disconnected') this.transition('disconnected'); return }
    if (this.state !== 'disconnecting') {
      this.transition('disconnecting')
      this.cancelOpen?.(Error('Connection cancelled'))
      socket.destroy()
    }
    await this.closing
  }
}
