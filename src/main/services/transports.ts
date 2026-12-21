import type { ConnectionConfig, ConnectionState, Transport, TransportEvent } from '../../shared/contracts/transport'
import { validateConfig } from '../../shared/contracts/transport'
import { createSimulator } from '../../shared/simulator'
import { InjectedSerialTransport, type SerialFactory, type SerialTransportOptions } from './injected-serial'

// No production caller supplies a native factory. The isolated Linux test
// harness injects only endpoints allocated by its own Python PTY subprocess.
export class SerialTransport extends InjectedSerialTransport {
  constructor(private readonly fixtureFactory?: SerialFactory, options: SerialTransportOptions = {}) {
    super(fixtureFactory ?? (() => { throw Error('Physical communication is disabled: approved fixture protocol required') }), options)
  }
  async connect(config: ConnectionConfig): Promise<void> {
    if (!this.fixtureFactory) throw Error('Physical communication is disabled: approved fixture protocol required')
    await super.connect(config)
  }
  async write(data: Uint8Array): Promise<void> {
    if (!this.fixtureFactory) throw Error('Physical communication is disabled')
    await super.write(data)
  }
}

export class MockSerialTransport implements Transport {
  state: ConnectionState = 'disconnected'
  private listeners = new Set<(event: TransportEvent) => void>()
  subscribe(listener: (event: TransportEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  protected emit(event: TransportEvent) { for (const listener of this.listeners) listener(event) }
  private setState(state: ConnectionState) { this.state = state; this.emit({ type: 'state', state }) }
  async connect(config: ConnectionConfig): Promise<void> {
    if (this.state === 'connecting' || this.state === 'connected' || this.state === 'disconnecting') throw new Error('Connection already active')
    const errors = validateConfig(config); if (errors.length) throw new Error(errors.join('; '))
    this.setState('connecting'); this.setState('connected')
  }
  async write(_data: Uint8Array): Promise<void> { if (this.state !== 'connected') throw new Error('Not connected') }
  receive(data: Uint8Array): void { if (this.state === 'connected') this.emit({ type: 'data', data }) }
  lose(): void { if (this.state === 'connected') this.setState('lost') }
  async disconnect(): Promise<void> { if (this.state !== 'disconnected') { this.setState('disconnecting'); this.setState('disconnected') } }
}

export interface SimulationSettings { latencyMs: number; fragment: boolean; combined: boolean; timeout: boolean; disconnect: boolean; failConnect: boolean; lineEnding: 'none' | 'lf' | 'cr' | 'crlf' }
export const defaultSimulationSettings: SimulationSettings = { latencyMs: 10, fragment: false, combined: false, timeout: false, disconnect: false, failConnect: false, lineEnding: 'lf' }
export class SimulatorTransport extends MockSerialTransport {
  private readonly simulator = createSimulator()
  private timers = new Set<ReturnType<typeof setTimeout>>()
  constructor(private readonly settings: SimulationSettings = defaultSimulationSettings) { super() }
  async connect(config: ConnectionConfig): Promise<void> { if (this.settings.failConnect) throw Error('Simulated connection failure'); await super.connect(config); this.simulator('connect') }
  async write(data: Uint8Array): Promise<void> {
    await super.write(data)
    const input = new TextDecoder().decode(data).trim()
    if (!input || input.length > 512) throw new Error('Invalid simulator command')
    if (this.settings.disconnect) { this.lose(); return }
    if (this.settings.timeout) return
    const reply = new TextEncoder().encode(this.simulator.command(input).reply + '\n' + (this.settings.combined ? 'SIMULATED EXTRA\n' : ''))
    const timer = setTimeout(() => { this.timers.delete(timer); if (this.settings.fragment && reply.length > 1) { const mid = Math.floor(reply.length / 2); this.receive(reply.slice(0, mid)); this.receive(reply.slice(mid)) } else this.receive(reply) }, this.settings.latencyMs)
    this.timers.add(timer)
  }
  async disconnect(): Promise<void> { this.clearTimers(); this.simulator('disconnect'); await super.disconnect() }
  lose(): void { this.clearTimers(); this.simulator('drop'); super.lose() }
  private clearTimers() { for (const timer of this.timers) clearTimeout(timer); this.timers.clear() }
}
