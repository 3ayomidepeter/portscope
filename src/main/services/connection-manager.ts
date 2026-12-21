import type { Action, DeviceResult, Status } from '../../shared/contracts'
import type { ConnectionConfig, ConnectionState, Transport } from '../../shared/contracts/transport'
import { LineSession } from './line-session'
import { defaultSimulationSettings, SimulatorTransport, type SimulationSettings } from './transports'

const config: ConnectionConfig = { path: 'SIM-01', baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs: 1000 }
const endings = { none: '', lf: '\n', cr: '\r', crlf: '\r\n' } as const
export interface ConnectionManagerOptions {
  config?: () => ConnectionConfig
  label?: string
  validateReply?: (command: string, reply: string) => void
  versionFromReply?: (reply: string) => string | undefined
  onTransportError?: (message: string) => void
}
export class ConnectionManager {
  state: ConnectionState = 'disconnected'
  private transport?: Transport
  private session?: LineSession
  private unsubscribe?: () => void
  private generation = 0
  private cancelConnect?: () => void
  private version = '—'
  private settings = { ...defaultSimulationSettings }
  private activeConfig = { ...config }
  private commandPending = false
  private disposed = false
  private cleanupPending?: Promise<void>
  private readonly listeners = new Set<(state: ConnectionState) => void>()
  constructor(private readonly factory: (settings: SimulationSettings) => Transport = settings => new SimulatorTransport(settings), private readonly options: ConnectionManagerOptions = {}) {}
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
    if (this.disposed) throw Error('Connection manager is disposed')
    if (['connecting','connected','disconnecting'].includes(this.state)) throw Error('Connection already active')
    this.activeConfig = this.options.config?.() ?? { ...config, lineEnding: this.settings.lineEnding }
    const generation = ++this.generation; this.transition('connecting'); this.version = '—'
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // A lost transport may already be closing asynchronously. Reserve the
      // connecting state immediately, but do not create a new native handle
      // until every caller observes the same completed cleanup operation.
      if (this.cleanupPending || this.transport) await this.cleanup()
      if (generation !== this.generation || this.disposed) throw Error('Connection cancelled')
      const transport = this.factory({ ...this.settings }); this.transport = transport
      this.unsubscribe = transport.subscribe(event => { if (generation !== this.generation) return; if (event.type === 'error') this.options.onTransportError?.(event.message); if (!['connecting','connected'].includes(this.state)) return; if ((event.type === 'state' && (event.state === 'lost' || event.state === 'error')) || event.type === 'error') { this.transition(event.type === 'error' || event.state === 'error' ? 'error' : 'lost'); this.version = '—'; queueMicrotask(() => { if (generation === this.generation && (this.state === 'lost' || this.state === 'error')) void this.cleanup().catch(() => {}) }) } })
      const opening = transport.connect({ ...this.activeConfig })
      void opening.then(() => { if (generation !== this.generation) void transport.disconnect().catch(() => {}) }, () => {})
      await Promise.race([opening, new Promise<never>((_, reject) => { this.cancelConnect = () => reject(Error('Connection cancelled')); timer = setTimeout(() => reject(Error('Connection timed out')), this.activeConfig.timeoutMs) })])
      if (generation !== this.generation) throw Error('Connection cancelled')
      if (this.state !== 'connecting') throw Error('Connection interrupted')
      this.session = new LineSession(transport, 8192, endings[this.activeConfig.lineEnding]); this.transition('connected'); return this.result(`${this.options.label ?? 'SIM-01'} ready`)
    } catch (error) {
      if (generation === this.generation) { if (this.state === 'connecting') this.transition('error'); ++this.generation; this.cancelConnect = undefined; void this.cleanup().catch(() => {}) }
      throw error
    } finally { if (timer) clearTimeout(timer); if (generation === this.generation) this.cancelConnect = undefined }
  }
  async command(input: string): Promise<DeviceResult> {
    if (this.state !== 'connected' || !this.session) throw Error(`${this.options.label ?? 'Simulator'} is not connected`)
    if (this.commandPending) throw Error('Request already pending')
    this.commandPending = true
    const generation = this.generation
    try { const reply = await this.session.request(input, this.activeConfig.timeoutMs); if (generation !== this.generation) throw Error('Session changed'); this.options.validateReply?.(input, reply); if (input.trim().toUpperCase() === 'VERSION') { const version = this.options.versionFromReply ? this.options.versionFromReply(reply) : reply === 'FW 1.4.2' ? '1.4.2' : undefined; if (version) this.version = version }; return this.result(reply) }
    catch (error) { if (generation === this.generation) { if ((this.state as ConnectionState) === 'connected') this.transition('error'); this.version = '—'; await this.cleanup() }; throw error }
    finally { if (generation === this.generation) this.commandPending = false }
  }
  async action(action: Action): Promise<DeviceResult> {
    if (action === 'connect') return this.connect()
    if (action === 'disconnect' || action === 'drop') { await this.disconnect(action === 'drop'); return this.result(action === 'drop' ? 'Connection lost' : 'Offline') }
    return this.command(action)
  }
  async disconnect(lost = false): Promise<void> { if (this.state === 'disconnected') return; if (this.state === 'disconnecting') throw Error('Disconnect already active'); ++this.generation; this.cancelConnect?.(); this.cancelConnect = undefined; this.transition('disconnecting'); try { await this.cleanup(); this.version = '—'; this.transition(lost ? 'lost' : 'disconnected') } catch (error) { this.transition('error'); throw error } }
  private cleanup(): Promise<void> {
    if (this.cleanupPending) return this.cleanupPending
    this.commandPending = false; this.session?.dispose(); this.session = undefined; this.unsubscribe?.(); this.unsubscribe = undefined
    const transport = this.transport; this.transport = undefined
    if (!transport) return Promise.resolve()
    const pending = transport.disconnect().finally(() => { if (this.cleanupPending === pending) this.cleanupPending = undefined })
    this.cleanupPending = pending
    return pending
  }
  async dispose() { this.disposed = true; try { await this.disconnect() } finally { this.listeners.clear() } }
}
