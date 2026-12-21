import { describe, expect, it, vi } from 'vitest'
import { ExternalEmulatorService, validateEmulatorCommand, validateEmulatorConfig } from './external-emulator'
import { MockSerialTransport } from './transports'

const configuration = { port: 8765, timeoutMs: 100 }
const info = { name: 'PortScope Test Device', id: 'EMU-001', firmware: '1.0.0', hardware: '1.0', state: 'READY' }
class ProtocolTransport extends MockSerialTransport {
  commands: string[] = []
  response?: string
  silent = false
  invalid = false
  constructor(private readonly count: (direction: 'tx' | 'rx', bytes: number) => void) { super() }
  async write(data: Uint8Array) {
    await super.write(data)
    this.count('tx', data.byteLength)
    const command = Buffer.from(data).toString('utf8').replace(/\n$/, ''); this.commands.push(command)
    if (this.silent) return
    const reply = this.response ?? (command === 'PING' ? 'PONG' : command === 'VERSION' ? 'FW 1.0.0' : command === 'INFO' ? `INFO ${JSON.stringify(info)}` : command.startsWith('ECHO ') ? command : 'ERR UNKNOWN_COMMAND')
    const bytes = this.invalid ? Buffer.from([0xff, 10]) : Buffer.from(`${reply}\n`)
    queueMicrotask(() => { this.count('rx', bytes.byteLength); this.receive(bytes) })
  }
}
function fixture() {
  const transports: ProtocolTransport[] = []
  const service = new ExternalEmulatorService({ now: () => new Date('2026-12-21T10:00:00Z'), createTransport: (_port, count) => { const transport = new ProtocolTransport(count); transports.push(transport); return transport } })
  return { service, transports }
}

describe('external emulator service', () => {
  it('validates exact configuration keys and rejects shell/control/multiline framing input', () => {
    expect(validateEmulatorConfig(configuration)).toEqual(configuration)
    for (const value of [null, [], { ...configuration, host: 'other' }, { port: 0, timeoutMs: 100 }, { port: 65536, timeoutMs: 100 }, { port: 8765, timeoutMs: 60001 }, { port: '8765', timeoutMs: 100 }]) expect(() => validateEmulatorConfig(value)).toThrow('configuration')
    for (const value of ['', ' ', 'PING\nVERSION', 'ECHO\tbad', 'ECHO\0bad', 'x'.repeat(513), '\ud800', 42]) expect(() => validateEmulatorCommand(value)).toThrow('command')
    expect(validateEmulatorCommand('ECHO $(whoami); & text')).toBe('ECHO $(whoami); & text') // Data, never shell execution.
  })
  it('obtains metadata exclusively through the shared communication pipeline and counts wire bytes', async () => {
    const { service, transports } = fixture(), snapshots: number[] = [], unsubscribe = service.subscribe(value => snapshots.push(value.revision))
    await expect(service.command('PING')).rejects.toThrow('not connected')
    expect((await service.connect(configuration)).info).toBeUndefined()
    expect(service.isActive).toBe(true)
    expect(service.snapshot().connectedAt).toBe('2026-12-21T10:00:00.000Z')
    expect((await service.command('PING')).reply).toBe('PONG')
    expect((await service.command('VERSION')).snapshot.version).toBe('1.0.0')
    expect((await service.command('INFO')).snapshot.info).toEqual(info)
    expect((await service.command('ECHO café')).reply).toBe('ECHO café')
    expect((await service.command('UNKNOWN')).reply).toBe('ERR UNKNOWN_COMMAND')
    const replies = ['PONG', 'FW 1.0.0', `INFO ${JSON.stringify(info)}`, 'ECHO café', 'ERR UNKNOWN_COMMAND']
    expect(service.snapshot().txBytes).toBe(transports[0].commands.reduce((sum, line) => sum + Buffer.byteLength(`${line}\n`), 0))
    expect(service.snapshot().rxBytes).toBe(replies.reduce((sum, line) => sum + Buffer.byteLength(`${line}\n`), 0))
    expect(new Set(snapshots).size).toBe(snapshots.length)
    await service.disconnect(); expect(service.isActive).toBe(false); expect(service.snapshot().info).toBeUndefined()
    unsubscribe(); await service.dispose()
  })
  it('rejects duplicate attempts without destroying the active pending request', async () => {
    const { service, transports } = fixture(); await service.connect(configuration)
    await expect(service.connect(configuration)).rejects.toThrow('active')
    transports[0].silent = true
    const pending = service.command('PING')
    await expect(service.command('VERSION')).rejects.toThrow('pending')
    transports[0].receive(Buffer.from('PONG\n'))
    expect((await pending).reply).toBe('PONG'); expect(service.snapshot().state).toBe('connected')
    await service.dispose()
  })
  it('preserves ECHO whitespace and rejects Unicode control input', async () => {
    const { service } = fixture(); await service.connect(configuration)
    expect((await service.command('ECHO payload   ')).reply).toBe('ECHO payload   ')
    await expect(service.command('ECHO \u0085')).rejects.toThrow('Invalid')
    await service.dispose()
  })
  it('makes a timed-out stream unusable and prevents its late response updating the next session', async () => {
    vi.useFakeTimers()
    try {
      const { service, transports } = fixture(); await service.connect(configuration); transports[0].silent = true
      const pending = service.command('PING'), rejected = expect(pending).rejects.toThrow('timed out')
      await vi.advanceTimersByTimeAsync(100); await rejected
      expect(service.snapshot()).toMatchObject({ state: 'error', error: 'Request timed out' })
      await service.connect(configuration); transports[0].receive(Buffer.from('OLD\n'))
      expect((await service.command('VERSION')).snapshot).toMatchObject({ state: 'connected', version: '1.0.0', txBytes: 8, rxBytes: 9 })
      await service.dispose(); expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
  it('detects invalid replies and invalid UTF-8 instead of presenting fabricated data', async () => {
    const { service, transports } = fixture(); await service.connect(configuration)
    transports[0].response = 'FW bad'
    await expect(service.command('VERSION')).rejects.toThrow('Invalid'); expect(service.snapshot().state).toBe('error')
    await service.connect(configuration); transports[1].invalid = true
    await expect(service.command('PING')).rejects.toThrow('UTF-8'); expect(service.snapshot().version).toBe('—')
    await service.connect(configuration); transports[2].response = 'INFO {"name":"fabricated"}'
    await expect(service.command('INFO')).rejects.toThrow('INFO'); expect(service.snapshot().info).toBeUndefined()
    await service.dispose()
  })
  it('clears live metadata on loss, cancels pending commands and releases subscribers on disposal', async () => {
    const { service, transports } = fixture(); await service.connect(configuration); await service.command('INFO')
    transports[0].lose()
    expect(service.snapshot()).toMatchObject({ state: 'lost', error: 'External emulator connection lost' })
    expect(service.snapshot().info).toBeUndefined(); expect(service.isActive).toBe(false)
    await service.connect(configuration); transports[1].silent = true
    const pending = service.command('PING'), rejected = expect(pending).rejects.toThrow('closed')
    const listener = vi.fn(); service.subscribe(listener)
    await service.dispose(); await rejected; expect(listener).not.toHaveBeenCalled()
    await expect(service.connect(configuration)).rejects.toThrow('disposed')
    await service.dispose()
  })
})
