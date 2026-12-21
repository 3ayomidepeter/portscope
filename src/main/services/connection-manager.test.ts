import { describe, expect, it, vi } from 'vitest'
import { ConnectionManager } from './connection-manager'
import { MockSerialTransport, defaultSimulationSettings } from './transports'
import type { ConnectionConfig } from '../../shared/contracts/transport'

describe('connection manager', () => {
  it('routes commands through a fragmented and combined simulator transport', async () => {
    const manager = new ConnectionManager()
    const states: string[] = []; const unsubscribe = manager.subscribeState(state => states.push(state))
    manager.configure({ ...defaultSimulationSettings, latencyMs: 0, fragment: true, combined: true })
    expect((await manager.connect()).status).toBe('Connected')
    await expect(manager.connect()).rejects.toThrow('active')
    expect((await manager.command('PING')).reply).toBe('PONG')
    expect((await manager.action('VERSION')).version).toBe('1.4.2')
    await manager.disconnect(true); expect(manager.state).toBe('lost')
    expect((await manager.connect()).version).toBe('—'); await manager.dispose()
    expect(states).toEqual(['connecting', 'connected', 'disconnecting', 'lost', 'connecting', 'connected', 'disconnecting', 'disconnected'])
    unsubscribe()
  })
  it('cancels pending requests and ignores the previous session', async () => {
    const manager = new ConnectionManager()
    manager.configure({ ...defaultSimulationSettings, latencyMs: 100 })
    await manager.connect(); const pending = manager.command('PING'); const rejection = expect(pending).rejects.toThrow()
    await manager.disconnect(); await rejection
    await manager.connect(); expect((await manager.command('STATUS')).reply).toBe('SIM-01 Connected'); await manager.dispose()
  })
  it('fails safely after a timeout and reconnects without a stale response', async () => {
    vi.useFakeTimers()
    try { const manager = new ConnectionManager(); manager.configure({ ...defaultSimulationSettings, timeout: true })
      await manager.connect(); const pending = manager.command('PING'); const rejection = expect(pending).rejects.toThrow('timed out')
      await vi.advanceTimersByTimeAsync(1000); await rejection; expect(manager.state).toBe('error')
      manager.configure({ ...defaultSimulationSettings, latencyMs: 0 }); await manager.connect(); const next = manager.command('PING'); await vi.advanceTimersByTimeAsync(1); expect((await next).reply).toBe('PONG'); await manager.dispose()
    } finally { vi.useRealTimers() }
  })
  it('cancels a connection that completes after disconnect', async () => {
    let finish!: () => void
    class Slow extends MockSerialTransport { async connect(config: ConnectionConfig) { await new Promise<void>(resolve => { finish = resolve }); await super.connect(config) } }
    const transport = new Slow(), manager = new ConnectionManager(() => transport)
    const connecting = manager.connect(), rejected = expect(connecting).rejects.toThrow('cancelled')
    await manager.disconnect(); await rejected; finish(); await Promise.resolve(); await Promise.resolve()
    expect(manager.state).toBe('disconnected'); await manager.dispose()
  })
  it('surfaces simulated connection failures and unexpected loss', async () => {
    const manager = new ConnectionManager()
    manager.configure({ ...defaultSimulationSettings, failConnect: true })
    await expect(manager.connect()).rejects.toThrow('Simulated connection failure'); expect(manager.state).toBe('error')
    manager.configure({ ...defaultSimulationSettings, disconnect: true }); await manager.connect()
    await expect(manager.command('PING')).rejects.toThrow('Connection closed'); expect(manager.state).toBe('lost')
    await manager.dispose(); expect(manager.state).toBe('disconnected')
  })
  it('times out a connection and closes a handle that arrives late', async () => {
    vi.useFakeTimers()
    try {
      let finish!: () => void
      class Slow extends MockSerialTransport { async connect(config: ConnectionConfig) { await new Promise<void>(resolve => { finish = resolve }); await super.connect(config) } }
      const transport = new Slow(), manager = new ConnectionManager(() => transport)
      const connecting = manager.connect(), rejected = expect(connecting).rejects.toThrow('timed out')
      await vi.advanceTimersByTimeAsync(1000); await rejected; expect(manager.state).toBe('error')
      finish(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
      expect(transport.state).toBe('disconnected'); await manager.dispose()
    } finally { vi.useRealTimers() }
  })
  it('rejects concurrent commands while preserving the original valid request and transport', async () => {
    const transport = new MockSerialTransport(), manager = new ConnectionManager(() => transport)
    await manager.connect()
    const pending = manager.command('PING')
    await expect(manager.command('VERSION')).rejects.toThrow('pending')
    transport.receive(Buffer.from('PONG\n'))
    expect((await pending).reply).toBe('PONG'); expect(manager.state).toBe('connected')
    await manager.dispose()
  })
})
