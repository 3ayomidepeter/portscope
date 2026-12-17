import { describe, expect, it, vi } from 'vitest'
import { MockSerialTransport, SerialTransport, SimulatorTransport } from './transports'
import { validateConfig, type ConnectionConfig } from '../../shared/contracts/transport'
const config: ConnectionConfig = { path: 'SIM-01', baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs: 3000 }
describe('transport foundations', () => {
  it('validates configuration', () => {
    expect(validateConfig(config)).toEqual([])
    expect(validateConfig({ ...config, path: '', baudRate: 0, timeoutMs: 1 })).toHaveLength(3)
  })
  it('blocks live physical communication', async () => {
    const serial = new SerialTransport()
    await expect(serial.connect(config)).rejects.toThrow(/disabled/)
    await expect(serial.write(new Uint8Array([1]))).rejects.toThrow(/disabled/)
  })
  it('prevents duplicate connections and handles loss, reconnect and listener cleanup', async () => {
    const mock = new MockSerialTransport(), listener = vi.fn(), unsubscribe = mock.subscribe(listener)
    await mock.connect(config); await expect(mock.connect(config)).rejects.toThrow(/active/)
    mock.lose(); expect(mock.state).toBe('lost'); await mock.connect(config); expect(mock.state).toBe('connected')
    unsubscribe(); listener.mockClear(); mock.receive(new Uint8Array([1])); expect(listener).not.toHaveBeenCalled()
    await mock.disconnect(); expect(mock.state).toBe('disconnected')
  })
  it('simulates a delayed response and cancels it on disconnect', async () => {
    vi.useFakeTimers()
    try {
      const transport = new SimulatorTransport(), listener = vi.fn(); transport.subscribe(listener); await transport.connect(config)
      await transport.write(new TextEncoder().encode('PING')); await vi.advanceTimersByTimeAsync(10)
      expect(listener.mock.calls.some(([event]) => event.type === 'data' && new TextDecoder().decode(event.data) === 'PONG\n')).toBe(true)
      listener.mockClear(); await transport.write(new TextEncoder().encode('PING')); await transport.disconnect(); await vi.advanceTimersByTimeAsync(20)
      expect(listener.mock.calls.some(([event]) => event.type === 'data')).toBe(false)
    } finally { vi.useRealTimers() }
  })
})
