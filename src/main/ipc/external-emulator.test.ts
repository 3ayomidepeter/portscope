import { describe, expect, it, vi } from 'vitest'
import type { IpcMain, WebContents } from 'electron'
import { registerExternalEmulatorIpc } from './external-emulator'
import { ExternalEmulatorService } from '../services/external-emulator'
import { MockSerialTransport } from '../services/transports'

function fixture() {
  class EchoTransport extends MockSerialTransport {
    async write(data: Uint8Array) { await super.write(data); queueMicrotask(() => this.receive(Buffer.from(Buffer.from(data).toString() === 'PING\n' ? 'PONG\n' : 'FW 1.0.0\n'))) }
  }
  const service = new ExternalEmulatorService({ createTransport: () => new EchoTransport() })
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const ipc = { handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => handlers.set(channel, listener), removeHandler: (channel: string) => handlers.delete(channel) } as unknown as IpcMain
  const send = vi.fn(), contents = { mainFrame: {}, isDestroyed: () => false, send } as unknown as WebContents
  const dispose = registerExternalEmulatorIpc(ipc, contents, service)
  const event = { sender: contents, senderFrame: contents.mainFrame }
  return { service, handlers, contents, event, send, dispose, call: (operation: string, ...args: unknown[]) => handlers.get(`emulator:${operation}`)!(event, ...args) }
}

describe('external emulator IPC', () => {
  it('routes the narrow bridge through the real service and stops notifications after cleanup', async () => {
    const f = fixture()
    expect(f.call('status')).toMatchObject({ state: 'disconnected', port: 8765 })
    expect(await f.call('connect', { port: 43210, timeoutMs: 1000 })).toMatchObject({ state: 'connected', port: 43210 })
    expect(await f.call('command', 'PING')).toMatchObject({ reply: 'PONG', snapshot: { state: 'connected' } })
    expect(await f.call('command', 'VERSION')).toMatchObject({ reply: 'FW 1.0.0', snapshot: { version: '1.0.0' } })
    expect(f.send).toHaveBeenCalledWith('emulator:state', expect.objectContaining({ state: 'connected' }))
    const status = f.handlers.get('emulator:status')!
    f.dispose(); f.dispose(); expect(f.handlers.size).toBe(0)
    expect(() => status(f.event)).toThrow('Invalid')
    f.send.mockClear(); await f.service.dispose(); expect(f.send).not.toHaveBeenCalled()
  })
  it('rejects foreign senders, frames, URLs, host overrides, invalid values and unexpected arguments', async () => {
    const f = fixture(), connect = f.handlers.get('emulator:connect')!, value = { port: 8765, timeoutMs: 1000 }
    expect(() => connect({ ...f.event, sender: {} }, value)).toThrow('Invalid')
    expect(() => connect({ ...f.event, senderFrame: {} }, value)).toThrow('Invalid')
    expect(() => connect({ ...f.event, senderFrame: null }, value)).toThrow('Invalid')
    for (const args of [[], [value, true], ['tcp://127.0.0.1:8765'], [{ ...value, host: '192.168.1.1' }], [{ ...value, port: '8765' }], [{ ...value, timeoutMs: 0 }]]) expect(() => f.call('connect', ...args)).toThrow('Invalid')
    for (const args of [[], ['PING', 'VERSION'], ['PING\nVERSION'], ['PING\x00']]) expect(() => f.call('command', ...args)).toThrow('Invalid')
    expect(() => f.call('status', 'extra')).toThrow('Invalid')
    expect(() => f.call('disconnect', 'extra')).toThrow('Invalid')
    expect(f.service.snapshot().state).toBe('disconnected')
    f.dispose(); await f.service.dispose()
  })
  it('does not deliver events to a destroyed window or accept new requests from it', async () => {
    const f = fixture()
    vi.spyOn(f.contents, 'isDestroyed').mockReturnValue(true)
    expect(() => f.call('status')).toThrow('Invalid')
    await f.service.connect({ port: 8765, timeoutMs: 1000 })
    expect(f.send).not.toHaveBeenCalled()
    f.dispose(); await f.service.dispose()
  })
})
