import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import type { ConnectionConfig, TransportEvent } from '../../shared/contracts/transport'
import { TcpTransport } from './tcp-transport'

const config: ConnectionConfig = { path: '127.0.0.1:8765', baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs: 2000 }
class FakeSocket extends EventEmitter {
  destroyed = false
  connect = vi.fn((_options: unknown) => this)
  setNoDelay = vi.fn(() => this)
  write = vi.fn((_data: Buffer, callback: (error?: Error) => void) => { queueMicrotask(() => callback()); return true })
  destroy = vi.fn(() => { if (!this.destroyed) { this.destroyed = true; queueMicrotask(() => this.emit('close')) }; return this })
}
function fixture() {
  const socket = new FakeSocket(), count = vi.fn(), createSocket = vi.fn(() => socket as unknown as Socket)
  const transport = new TcpTransport(8765, { createSocket, onBytes: count })
  return { transport, socket, count, createSocket }
}

describe('localhost TCP transport', () => {
  it('uses only literal loopback and validates ports, framing and connection deadlines', async () => {
    for (const port of [0, -1, 65536, 1.2, NaN]) expect(() => new TcpTransport(port)).toThrow('port')
    const f = fixture()
    for (const changed of [{ path: 'example.com:8765' }, { timeoutMs: 99 }, { timeoutMs: 60001 }, { lineEnding: 'cr' as const }]) await expect(f.transport.connect({ ...config, ...changed })).rejects.toThrow('configuration')
    expect(f.createSocket).not.toHaveBeenCalled()
    const opening = f.transport.connect(config); f.socket.emit('connect'); await opening
    expect(f.socket.connect).toHaveBeenCalledExactlyOnceWith({ host: '127.0.0.1', port: 8765 })
    expect(f.socket.setNoDelay).toHaveBeenCalledWith(true)
    await f.transport.disconnect()
  })
  it('passes real bytes, counts completed writes/received chunks and removes socket listeners', async () => {
    const f = fixture(), events: TransportEvent[] = [], unsubscribe = f.transport.subscribe(event => events.push(event))
    const opening = f.transport.connect(config); f.socket.emit('connect'); await opening
    const payload = Buffer.from('ECHO café\n'), response = Buffer.from('ECHO café\n')
    await f.transport.write(payload); f.socket.emit('data', response)
    expect(f.socket.write.mock.calls[0][0]).toEqual(payload)
    expect(f.count.mock.calls).toEqual([['tx', payload.byteLength], ['rx', response.byteLength]])
    expect(events).toContainEqual({ type: 'data', data: new Uint8Array(response) })
    await f.transport.disconnect(); unsubscribe()
    expect(f.transport.state).toBe('disconnected')
    for (const event of ['connect', 'data', 'error', 'close']) expect(f.socket.listenerCount(event)).toBe(0)
    await expect(f.transport.write(payload)).rejects.toThrow('Not connected')
  })
  it('reports refusal and releases its timer and socket', async () => {
    vi.useFakeTimers()
    try {
      const f = fixture(), opening = f.transport.connect(config), rejected = expect(opening).rejects.toThrow('ECONNREFUSED')
      f.socket.emit('error', Error('ECONNREFUSED')); await rejected; await f.transport.disconnect()
      expect(f.socket.destroy).toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
  it('expires a stalled connection without leaving a deadline or listener', async () => {
    vi.useFakeTimers()
    try {
      const f = fixture(), opening = f.transport.connect({ ...config, timeoutMs: 100 }), rejected = expect(opening).rejects.toThrow('timed out')
      await vi.advanceTimersByTimeAsync(100); await rejected; await f.transport.disconnect()
      expect(f.socket.listenerCount('close')).toBe(0); expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
  it('cancels connecting and ignores a late connection notification', async () => {
    const f = fixture(), opening = f.transport.connect(config), rejected = expect(opening).rejects.toThrow('cancelled')
    await expect(f.transport.connect(config)).rejects.toThrow('active')
    await f.transport.disconnect(); await rejected; f.socket.emit('connect')
    expect(f.transport.state).toBe('disconnected'); expect(f.socket.listenerCount('connect')).toBe(0)
  })
  it('rejects oversized or overlapping writes and cancels a pending write on close', async () => {
    const f = fixture(), opening = f.transport.connect(config); f.socket.emit('connect'); await opening
    await expect(f.transport.write(new Uint8Array(2050))).rejects.toThrow('size')
    let late!: (error?: Error) => void
    f.socket.write.mockImplementation((_data, callback) => { late = callback; return false })
    const pending = f.transport.write(Buffer.from('PING\n')), rejected = expect(pending).rejects.toThrow('closed')
    await expect(f.transport.write(Buffer.from('VERSION\n'))).rejects.toThrow('pending')
    await f.transport.disconnect(); await rejected; late()
    expect(f.count).not.toHaveBeenCalled()
  })
  it('distinguishes unexpected remote close from an explicit disconnect', async () => {
    const f = fixture(), opening = f.transport.connect(config); f.socket.emit('connect'); await opening
    f.socket.emit('close'); expect(f.transport.state).toBe('lost')
    await f.transport.disconnect(); expect(f.transport.state).toBe('disconnected')
  })
})
