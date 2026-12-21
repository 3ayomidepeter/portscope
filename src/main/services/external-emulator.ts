import type { ExternalEmulatorConfig, ExternalEmulatorInfo, ExternalEmulatorResponse, ExternalEmulatorSnapshot } from '../../shared/contracts/emulator'
import type { Transport } from '../../shared/contracts/transport'
import { ConnectionManager } from './connection-manager'
import { TcpTransport } from './tcp-transport'

export function validateEmulatorConfig(value: unknown): ExternalEmulatorConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid emulator configuration')
  const input = value as Record<string, unknown>
  if (Object.keys(input).length !== 2 || !Object.keys(input).every(key => ['port', 'timeoutMs'].includes(key)) || !Number.isInteger(input.port) || (input.port as number) < 1 || (input.port as number) > 65535 || !Number.isInteger(input.timeoutMs) || (input.timeoutMs as number) < 100 || (input.timeoutMs as number) > 60000) throw Error('Invalid emulator configuration')
  return { port: input.port as number, timeoutMs: input.timeoutMs as number }
}
export function validateEmulatorCommand(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || Buffer.byteLength(value, 'utf8') > 2048 || /[\x00-\x1f\x7f-\x9f]/.test(value) || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value)) throw Error('Invalid emulator command')
  return value
}

function firmware(reply: string): string | undefined { return /^FW (\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)$/.exec(reply)?.[1] }
function deviceInfo(reply: string): ExternalEmulatorInfo {
  if (!reply.startsWith('INFO ')) throw Error('Invalid INFO response')
  let value: unknown
  try { value = JSON.parse(reply.slice(5)) } catch { throw Error('Invalid INFO response') }
  const keys = ['name', 'id', 'firmware', 'hardware', 'state']
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || !keys.every(key => typeof (value as Record<string, unknown>)[key] === 'string' && ((value as Record<string, string>)[key].length > 0 && (value as Record<string, string>)[key].length <= 256) && !/[\x00-\x1f\x7f]/.test((value as Record<string, string>)[key]))) throw Error('Invalid INFO response')
  const info = value as ExternalEmulatorInfo
  if (!firmware(`FW ${info.firmware}`)) throw Error('Invalid INFO firmware')
  return { name: info.name, id: info.id, firmware: info.firmware, hardware: info.hardware, state: info.state }
}
function validateReply(input: string, reply: string) {
  if (!reply || /[\x00-\x1f\x7f-\x9f]/.test(reply)) throw Error('Invalid emulator response')
  if (reply.startsWith('ERR ')) return // A device error is an actual reply, not a lost TCP session.
  const command = input.trim().split(' ')[0].toUpperCase()
  const argument = input.includes(' ') ? input.slice(input.indexOf(' ') + 1) : ''
  if ((command === 'PING' && reply !== 'PONG') || (command === 'VERSION' && !firmware(reply)) || (command === 'STATUS' && !/^STATE [A-Z][A-Z0-9_-]{0,63}$/.test(reply)) || (command === 'UPTIME' && !/^UPTIME \d+$/.test(reply)) || (command === 'HELP' && reply !== 'COMMANDS PING VERSION STATUS INFO UPTIME ECHO HELP') || (command === 'ECHO' && reply !== (argument ? `ECHO ${argument}` : 'ECHO'))) throw Error('Invalid emulator response')
  if (command === 'INFO') deviceInfo(reply)
}

export interface ExternalEmulatorOptions {
  createTransport?: (port: number, onBytes: (direction: 'tx' | 'rx', count: number) => void) => Transport
  now?: () => Date
}

/** An independent session using the same manager and line framing as the simulator. */
export class ExternalEmulatorService {
  private readonly manager: ConnectionManager
  private readonly listeners = new Set<(snapshot: ExternalEmulatorSnapshot) => void>()
  private config: ExternalEmulatorConfig = { port: 8765, timeoutMs: 2000 }
  private value: ExternalEmulatorSnapshot = { revision: 0, state: 'disconnected', port: 8765, version: '—', txBytes: 0, rxBytes: 0 }
  private disposed = false
  private epoch = 0
  private readonly unsubscribe: () => void
  constructor(private readonly options: ExternalEmulatorOptions = {}) {
    this.manager = new ConnectionManager(() => {
      const epoch = this.epoch
      const count = (direction: 'tx' | 'rx', bytes: number) => {
        if (this.disposed || epoch !== this.epoch) return
        const field = direction === 'tx' ? 'txBytes' : 'rxBytes'
        this.value[field] = Math.min(Number.MAX_SAFE_INTEGER, this.value[field] + bytes)
        this.publish()
      }
      return this.options.createTransport?.(this.config.port, count) ?? new TcpTransport(this.config.port, { onBytes: count })
    }, { config: () => ({ path: `127.0.0.1:${this.config.port}`, baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs: this.config.timeoutMs }), label: 'External emulator', validateReply, versionFromReply: firmware, onTransportError: message => { this.value.error = message; this.publish() } })
    this.unsubscribe = this.manager.subscribeState(state => {
      this.value.state = state
      if (state === 'connected') this.value.connectedAt = (this.options.now?.() ?? new Date()).toISOString()
      else { delete this.value.connectedAt; delete this.value.info; this.value.version = '—' }
      if (state === 'lost') this.value.error = 'External emulator connection lost'
      this.publish()
    })
  }
  get isActive() { return ['connecting', 'connected', 'disconnecting'].includes(this.manager.state) }
  snapshot(): ExternalEmulatorSnapshot { return { ...this.value, ...(this.value.info ? { info: { ...this.value.info } } : {}) } }
  subscribe(listener: (snapshot: ExternalEmulatorSnapshot) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  private publish() { if (this.disposed) return; ++this.value.revision; for (const listener of this.listeners) listener(this.snapshot()) }
  private assertLive() { if (this.disposed) throw Error('External emulator is disposed') }
  async connect(value: ExternalEmulatorConfig): Promise<ExternalEmulatorSnapshot> {
    this.assertLive()
    const config = validateEmulatorConfig(value)
    if (this.isActive) throw Error('Connection already active')
    const epoch = ++this.epoch
    this.config = config
    this.value = { revision: this.value.revision, state: this.manager.state, port: config.port, version: '—', txBytes: 0, rxBytes: 0 }
    try { await this.manager.connect(); return this.snapshot() }
    catch (error) { if (epoch === this.epoch) { this.value.error = error instanceof Error ? error.message : 'Connection failed'; this.publish() }; throw error }
  }
  async command(value: string): Promise<ExternalEmulatorResponse> {
    this.assertLive()
    const input = validateEmulatorCommand(value), epoch = this.epoch
    try {
      const result = await this.manager.command(input)
      if (epoch !== this.epoch) throw Error('Session changed')
      if (result.version !== '—') this.value.version = result.version
      if (input.trim().toUpperCase() === 'INFO' && result.reply.startsWith('INFO ')) { this.value.info = deviceInfo(result.reply); this.value.version = this.value.info.firmware }
      delete this.value.error
      this.publish()
      return { reply: result.reply, snapshot: this.snapshot() }
    } catch (error) {
      if (epoch === this.epoch) { this.value.error = error instanceof Error ? error.message : 'Command failed'; this.publish() }
      throw error
    }
  }
  async disconnect(): Promise<ExternalEmulatorSnapshot> {
    this.assertLive(); ++this.epoch
    await this.manager.disconnect(); delete this.value.error; this.publish(); return this.snapshot()
  }
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true; ++this.epoch; this.unsubscribe(); this.listeners.clear()
    await this.manager.dispose()
  }
}
