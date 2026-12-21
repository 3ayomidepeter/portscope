import { afterEach, describe, expect, it } from 'vitest'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { startEmulator, type PythonEmulator } from '../../../scripts/python-emulator.cjs'
import { ExternalEmulatorService } from './external-emulator'

const processes: PythonEmulator[] = [], services: ExternalEmulatorService[] = []
async function python(args: string[] = [], port = 0) { const process = await startEmulator({ args, port }); processes.push(process); return process }
function service() { const value = new ExternalEmulatorService(); services.push(value); return value }
async function waitFor(condition: () => boolean, label: string) {
  const end = Date.now() + 5000
  while (!condition()) { if (Date.now() >= end) throw Error(`Timed out: ${label}`); await new Promise(resolve => setTimeout(resolve, 10)) }
}
afterEach(async () => {
  const errors: unknown[] = []
  for (const manager of services.splice(0)) try { await manager.dispose() } catch (error) { errors.push(error) }
  for (const process of processes.splice(0)) try { await process.stop() } catch (error) { errors.push(error) }
  if (errors.length) throw new AggregateError(errors, 'TCP integration cleanup failed')
})

describe('real independent Python emulator over localhost TCP', () => {
  it('exchanges every command through ConnectionManager/LineSession, proves ECHO origin, and counts wire bytes', async () => {
    const process = await python(), manager = service()
    const state = await manager.connect({ port: process.port, timeoutMs: 2000 })
    expect(state.state).toBe('connected')
    expect(state.info).toBeUndefined()
    const marker = `real-python-${randomUUID()}-é`
    const commands = ['PING', 'VERSION', 'STATUS', 'INFO', 'UPTIME', `ECHO ${marker}`, 'HELP', 'UNKNOWN', 'ECHO payload  ']
    const replies: string[] = []
    for (const command of commands) replies.push((await manager.command(command)).reply)
    expect(replies[0]).toBe('PONG')
    expect(replies[1]).toBe('FW 1.0.0')
    expect(replies[2]).toBe('STATE READY')
    expect(replies[3]).toMatch(/^INFO /)
    expect(replies[4]).toMatch(/^UPTIME \d+$/)
    expect(replies[5]).toBe(`ECHO ${marker}`)
    expect(replies[6]).toBe('COMMANDS PING VERSION STATUS INFO UPTIME ECHO HELP')
    expect(replies[7]).toBe('ERR UNKNOWN_COMMAND')
    expect(replies[8]).toBe('ECHO payload  ')
    await waitFor(() => process.events.some(event => event.command === `ECHO ${marker}` && event.reply === `ECHO ${marker}`), 'Python trace confirms received and answered unique ECHO')
    expect(manager.snapshot()).toMatchObject({ version: '1.0.0', info: { name: 'PortScope Test Device', id: 'EMU-001', firmware: '1.0.0', hardware: '1.0', state: 'READY' },
      txBytes: commands.reduce((total, line) => total + Buffer.byteLength(line + '\n'), 0), rxBytes: replies.reduce((total, line) => total + Buffer.byteLength(line + '\n'), 0) })
    expect((await manager.disconnect()).state).toBe('disconnected')
    expect((await process.stop()).code).toBe(0)
  })

  it('assembles delayed fragmented multibyte UTF-8 replies from a separate Python process', async () => {
    const process = await python(['--latency-ms', '20', '--fragment-size', '1', '--fragment-delay-ms', '2']), manager = service()
    await manager.connect({ port: process.port, timeoutMs: 3000 })
    expect((await manager.command('ECHO café — 🌍')).reply).toBe('ECHO café — 🌍')
    expect((await manager.command('VERSION')).snapshot.version).toBe('1.0.0')
  })

  it('reports connection refusal and can connect once the emulator starts on that port', async () => {
    const listener = createServer()
    await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve) })
    const address = listener.address(); if (!address || typeof address === 'string') throw Error('Missing test port')
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
    const manager = service()
    await expect(manager.connect({ port: address.port, timeoutMs: 1000 })).rejects.toThrow()
    expect(manager.snapshot().state).toBe('error')
    const process = await python([], address.port)
    await manager.connect({ port: process.port, timeoutMs: 2000 })
    expect((await manager.command('PING')).reply).toBe('PONG')
  })

  it('fails a response timeout, closes the old session, and reconnects without accepting its late reply', async () => {
    const delayed = await python(['--latency-ms', '500']), manager = service()
    await manager.connect({ port: delayed.port, timeoutMs: 100 })
    await expect(manager.command('ECHO stale-payload')).rejects.toThrow(/timed out/i)
    expect(manager.snapshot().state).toBe('error')
    // Keep the original Python process alive while its old delayed write is
    // scheduled. A fresh socket must receive only its own request's response.
    await manager.connect({ port: delayed.port, timeoutMs: 2000 })
    expect((await manager.command('ECHO fresh-payload')).reply).toBe('ECHO fresh-payload')
    expect(manager.snapshot().txBytes).toBe(Buffer.byteLength('ECHO fresh-payload\n'))
  })

  it('handles suppressed replies and disconnect during a pending request without an automatic resend', async () => {
    const process = await python(['--fault', 'timeout']), manager = service()
    await manager.connect({ port: process.port, timeoutMs: 5000 })
    const response = manager.command('PING'), rejection = expect(response).rejects.toThrow()
    await waitFor(() => process.events.some(event => event.command === 'PING'), 'request arrives at Python')
    await manager.disconnect(); await rejection
    expect(process.events.filter(event => event.command === 'PING')).toHaveLength(1)
    expect(manager.snapshot().state).toBe('disconnected')
  })

  it('detects an idle server shutdown and reconnects after restarting the independent process', async () => {
    const first = await python(), manager = service(), states: string[] = []
    const unsubscribe = manager.subscribe(snapshot => states.push(snapshot.state))
    await manager.connect({ port: first.port, timeoutMs: 2000 })
    await manager.command('VERSION')
    await first.stop()
    await waitFor(() => ['lost', 'error'].includes(manager.snapshot().state), 'server closure reaches connection manager')
    expect(manager.snapshot().version).toBe('—')
    const second = await python([], first.port)
    expect(second.pid).not.toBe(first.pid)
    await manager.connect({ port: second.port, timeoutMs: 2000 })
    expect(manager.snapshot().version).toBe('—')
    expect((await manager.command('PING')).reply).toBe('PONG')
    unsubscribe(); await manager.dispose()
    expect(states).toContain('connected')
  })

  it('propagates unexpected termination during a request and rejects invalid UTF-8 responses', async () => {
    const dropped = await python(['--fault', 'disconnect']), manager = service()
    await manager.connect({ port: dropped.port, timeoutMs: 2000 })
    await expect(manager.command('PING')).rejects.toThrow()
    expect(['lost', 'error']).toContain(manager.snapshot().state)
    await dropped.stop()
    const invalid = await python(['--fault', 'invalid'], dropped.port)
    await manager.connect({ port: invalid.port, timeoutMs: 2000 })
    await expect(manager.command('PING')).rejects.toThrow(/invalid|utf|protocol/i)
    expect(manager.snapshot().state).toBe('error')
  })

  it('prevents overlapping requests and disposes a pending request, socket and state subscriptions', async () => {
    const process = await python(['--latency-ms', '100']), manager = service()
    await manager.connect({ port: process.port, timeoutMs: 2000 })
    await expect(manager.connect({ port: process.port, timeoutMs: 2000 })).rejects.toThrow(/active|connected|progress/i)
    const pending = manager.command('PING'), rejected = expect(pending).rejects.toThrow()
    await expect(manager.command('VERSION')).rejects.toThrow(/pending|progress|active|busy/i)
    await manager.dispose(); await rejected
    await expect(manager.connect({ port: process.port, timeoutMs: 2000 })).rejects.toThrow(/disposed|closed/i)
    expect((await process.stop()).code).toBe(0)
  })
})
