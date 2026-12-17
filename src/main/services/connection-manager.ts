import type { Action, DeviceResult, Status } from '../../shared/contracts'
import type { ConnectionConfig, ConnectionState, Transport } from '../../shared/contracts/transport'
import { LineSession } from './line-session'
import { defaultSimulationSettings, SimulatorTransport, type SimulationSettings } from './transports'

const config: ConnectionConfig = { path: 'SIM-01', baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs: 1000 }
const endings = { none: '', lf: '\n', cr: '\r', crlf: '\r\n' } as const
export class ConnectionManager {
  state: ConnectionState = 'disconnected'
  private transport?: Transport
  private session?: LineSession
  private unsubscribe?: () => void
  private generation = 0
  private cancelConnect?: () => void
  private version = '—'
  private settings = { ...defaultSimulationSettings }
  private readonly listeners = new Set<(state: ConnectionState) => void>()
  constructor(private readonly factory: (settings: SimulationSettings) => Transport = settings => new SimulatorTransport(settings)) {}
  subscribeState(listener: (state: ConnectionState) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private transition(next: ConnectionState) {
    const allowed: Record<ConnectionState, ConnectionState[]> = { disconnected: ['connecting'], connecting: ['connected', 'disconnecting', 'lost', 'error'], connected: ['disconnecting', 'lost', 'error'], disconnecting: ['disconnected', 'lost', 'error'], lost: ['connecting', 'disconnecting'], error: ['connecting', 'disconnecting'] }
    if (!allowed[this.state].includes(next)) throw Error(`Invalid transition: ${this.state} → ${next}`)
    this.state = next
    for (const listener of this.listeners) listener(next)
  }
  configure(value: SimulationSettings) {
    if (!value || !Number.isInteger(value.latencyMs) || value.latencyMs < 0 || value.latencyMs > 5000 || !['none','lf','cr','crlf'].includes(value.lineEnding) || !['fragment','combined','timeout','disconnect','failConnect'].every(k => typeof value[k as keyof SimulationSettings] === 'boolean')) throw Error('Invalid simulation settings')
    if (this.state === 'connecting' || this.state === 'disconnecting') throw Error('Connection is changing')
    this.settings = { ...value }
  }
  private get status(): Status { return this.state === 'connected' ? 'Connected' : this.state === 'lost' || this.state === 'error' ? 'Connection lost' : 'Offline' }
  private result(reply: string): DeviceResult { return { status: this.status, version: this.version, reply } }
  async connect(): Promise<DeviceResult> {
    if (['connecting','connected','disconnecting'].includes(this.state)) throw Error('Connection already active')
    const generation = ++this.generation, transport = this.factory({ ...this.settings }); this.transport = transport; this.transition('connecting'); this.version = '—'
    this.unsubscribe = transport.subscribe(event => { if (generation !== this.generation || !['connecting','connected'].includes(this.state)) return; if ((event.type === 'state' && (event.state === 'lost' || event.state === 'error')) || event.type === 'error') { this.transition(event.type === 'error' || event.state === 'error' ? 'error' : 'lost'); this.version = '—'; queueMicrotask(() => { if (generation === this.generation && (this.state === 'lost' || this.state === 'error')) void this.cleanup().catch(() => {}) }) } })
    let timer: ReturnType<typeof setTimeout> | undefined
    const opening = transport.connect({ ...config, lineEnding: this.settings.lineEnding })
    void opening.then(() => { if (generation !== this.generation) void transport.disconnect() }, () => {})
    try {
      await Promise.race([opening, new Promise<never>((_, reject) => { this.cancelConnect = () => reject(Error('Connection cancelled')); timer = setTimeout(() => reject(Error('Connection timed out')), config.timeoutMs) })])
      if (generation !== this.generation) throw Error('Connection cancelled')
      if (this.state !== 'connecting') throw Error('Connection interrupted')
      this.session = new LineSession(transport, 8192, endings[this.settings.lineEnding]); this.transition('connected'); return this.result('SIM-01 ready')
    } catch (error) {
      if (generation === this.generation) { if (this.state === 'connecting') this.transition('error'); this.unsubscribe?.(); this.unsubscribe = undefined; this.transport = undefined; ++this.generation; void transport.disconnect(); void opening.then(() => transport.disconnect(), () => {}) }
      throw error
    } finally { if (timer) clearTimeout(timer); if (generation === this.generation) this.cancelConnect = undefined }
  }
  async command(input: string): Promise<DeviceResult> {
    if (this.state !== 'connected' || !this.session) throw Error('Simulator is not connected')
    const generation = this.generation
    try { const reply = await this.session.request(input, config.timeoutMs); if (generation !== this.generation) throw Error('Session changed'); if (input.trim().toUpperCase() === 'VERSION' && reply === 'FW 1.4.2') this.version = '1.4.2'; return this.result(reply) }
    catch (error) { if (generation === this.generation) { if ((this.state as ConnectionState) === 'connected') this.transition('error'); this.version = '—'; await this.cleanup() }; throw error }
  }
  async action(action: Action): Promise<DeviceResult> {
    if (action === 'connect') return this.connect()
    if (action === 'disconnect' || action === 'drop') { await this.disconnect(action === 'drop'); return this.result(action === 'drop' ? 'Connection lost' : 'Offline') }
    return this.command(action)
  }
  async disconnect(lost = false): Promise<void> { if (this.state === 'disconnected') return; if (this.state === 'disconnecting') throw Error('Disconnect already active'); ++this.generation; this.cancelConnect?.(); this.cancelConnect = undefined; this.transition('disconnecting'); try { await this.cleanup(); this.version = '—'; this.transition(lost ? 'lost' : 'disconnected') } catch (error) { this.transition('error'); throw error } }
  private async cleanup() { this.session?.dispose(); this.session = undefined; this.unsubscribe?.(); this.unsubscribe = undefined; const transport = this.transport; this.transport = undefined; await transport?.disconnect() }
  async dispose() { await this.disconnect() }
}
