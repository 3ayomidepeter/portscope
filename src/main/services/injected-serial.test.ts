import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { InjectedSerialTransport, type SerialHandle } from './injected-serial'
import { SerialTransport } from './transports'
import type { ConnectionConfig } from '../../shared/contracts/transport'
const config: ConnectionConfig = { path: 'mock', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs: 1000 }
it('uses only its injected factory and removes listeners on close', async () => {
  class Handle extends EventEmitter {
    open(callback: (error?: Error) => void) { callback() }
    write(_data: Uint8Array, callback: (error?: Error) => void) { callback() }
    close(callback: (error?: Error) => void) { callback() }
  }
  const handle = new Handle(), factory = vi.fn(() => handle as unknown as SerialHandle), transport = new InjectedSerialTransport(factory), listener = vi.fn()
  const unsubscribe = transport.subscribe(listener); await transport.connect(config); await transport.write(new Uint8Array([1]))
  handle.emit('data', new Uint8Array([2])); expect(listener).toHaveBeenCalledWith({ type: 'data', data: new Uint8Array([2]) })
  await transport.disconnect(); unsubscribe(); expect(factory).toHaveBeenCalledTimes(1); expect(handle.listenerCount('data')).toBe(0); expect(handle.listenerCount('error')).toBe(0); expect(handle.listenerCount('close')).toBe(0)
})

class ControlledHandle extends EventEmitter {
  isOpen = false
  openCallback?: (error?: Error | null) => void
  writeCallback?: (error?: Error | null) => void
  closeCalls = 0
  open(callback: (error?: Error | null) => void) { this.openCallback = callback }
  opened(error?: Error) { this.isOpen = !error; this.openCallback?.(error) }
  write(_data: Uint8Array, callback: (error?: Error | null) => void) { this.writeCallback = callback }
  close(callback: (error?: Error | null) => void) { this.isOpen = false; this.closeCalls++; this.emit('close'); callback() }
}
it('keeps production SerialTransport disabled without a designated injected factory', async () => {
  const transport = new SerialTransport()
  await expect(transport.connect({ ...config, path: 'COM13' })).rejects.toThrow(/disabled/i)
  await expect(transport.write(new Uint8Array([1]))).rejects.toThrow(/disabled/i)
  expect(transport.state).toBe('disconnected')
})
it('closes a native open that succeeds after cancellation and releases every listener', async () => {
  const handle = new ControlledHandle(), transport = new SerialTransport(() => handle as unknown as SerialHandle)
  const opening = transport.connect(config), rejected = expect(opening).rejects.toThrow(/cancel/i)
  const closing = transport.disconnect()
  handle.opened()
  await rejected; await closing
  expect(handle.closeCalls).toBe(1)
  expect(handle.eventNames()).toEqual([])
  expect(transport.state).toBe('disconnected')
  await transport.disconnect(); expect(handle.closeCalls).toBe(1)
})
it('cancels pending writes and ignores late callbacks and data from an old handle', async () => {
  const handle = new ControlledHandle(), onBytes = vi.fn(), listener = vi.fn()
  const transport = new SerialTransport(() => handle as unknown as SerialHandle, { onBytes })
  transport.subscribe(listener)
  const opening = transport.connect(config); handle.opened(); await opening
  const writing = transport.write(new Uint8Array([1, 2])), rejected = expect(writing).rejects.toThrow(/cancel/i)
  await transport.disconnect(); await rejected
  handle.writeCallback?.(); handle.emit('data', Buffer.from('late'))
  expect(onBytes).not.toHaveBeenCalled()
  expect(listener).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'data' }))
  expect(handle.eventNames()).toEqual([])
})
it('counts accepted write bytes and received raw bytes including delimiters', async () => {
  const handle = new ControlledHandle(), onBytes = vi.fn()
  const transport = new SerialTransport(() => handle as unknown as SerialHandle, { onBytes })
  const opening = transport.connect(config); handle.opened(); await opening
  const writing = transport.write(Buffer.from('PING\n')); handle.writeCallback?.(); await writing
  handle.emit('data', Buffer.from('PONG\n'))
  expect(onBytes.mock.calls).toEqual([['tx', 5], ['rx', 5]])
  await transport.disconnect()
})
it('does not close an unopened failed handle and handles native errors during a write', async () => {
  const failed = new ControlledHandle(), first = new SerialTransport(() => failed as unknown as SerialHandle)
  const opening = first.connect(config), rejectedOpen = expect(opening).rejects.toThrow('permission denied')
  failed.opened(Error('permission denied')); await rejectedOpen; await first.disconnect()
  expect(failed.closeCalls).toBe(0); expect(failed.eventNames()).toEqual([])
  const handle = new ControlledHandle(), listener = vi.fn(), transport = new SerialTransport(() => handle as unknown as SerialHandle)
  transport.subscribe(listener)
  const connected = transport.connect(config); handle.opened(); await connected
  const writing = transport.write(Buffer.from('PING\n')), rejectedWrite = expect(writing).rejects.toThrow('native failure')
  handle.emit('error', Error('native failure')); await rejectedWrite
  expect(transport.state).toBe('error')
  expect(listener).toHaveBeenCalledWith({ type: 'error', message: 'native failure' })
  await transport.disconnect(); expect(handle.closeCalls).toBe(1)
})
