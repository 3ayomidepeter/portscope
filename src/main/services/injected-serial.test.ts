import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { InjectedSerialTransport, type SerialHandle } from './injected-serial'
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
