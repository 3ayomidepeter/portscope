import { describe, expect, it, vi } from 'vitest'
import type { IpcMain, WebContents } from 'electron'
import type { FirmwareTransferService } from '../services/firmware-transfer'
import { registerFirmwareIpc } from './firmware'

function fixture(enabled = true) {
  const handlers = new Map<string, (...args: any[]) => any>()
  const ipc = { handle: (channel: string, handler: (...args: any[]) => any) => handlers.set(channel, handler), removeHandler: (channel: string) => handlers.delete(channel) }
  const contents = { isDestroyed: () => false, mainFrame: {}, send: vi.fn() } as unknown as WebContents
  const unsubscribe = vi.fn(), service = { snapshot: () => ({ enabled }), isActive: false, subscribe: () => unsubscribe, start: vi.fn(), resume: vi.fn(), cancel: vi.fn(), selectFile: vi.fn() }
  const picker = vi.fn(async () => '/chosen/fixture.psfw')
  const dispose = registerFirmwareIpc(ipc as Pick<IpcMain, 'handle' | 'removeHandler'>, contents, service as unknown as FirmwareTransferService, picker)
  const invoke = (channel: string, ...args: unknown[]) => handlers.get(`firmware:${channel}`)!({ sender: contents, senderFrame: contents.mainFrame }, ...args)
  return { handlers, contents, service, picker, dispose, invoke, unsubscribe }
}
describe('firmware IPC boundary', () => {
  it('rejects other windows, subframes, renderer paths and invalid chunk options', () => {
    const f = fixture(), handler = f.handlers.get('firmware:status')!
    expect(() => handler({ sender: {}, senderFrame: f.contents.mainFrame })).toThrow(/Invalid/)
    expect(() => handler({ sender: f.contents, senderFrame: {} })).toThrow(/Invalid/)
    expect(() => f.invoke('select', '/dev/ttyS0')).toThrow(/Invalid/)
    for (const value of [{ chunkSize: 70000 }, { chunkSize: 4096, path: 'COM13' }, null]) expect(() => f.invoke('start', value)).toThrow()
    f.dispose(); expect(f.handlers.size).toBe(0); expect(f.unsubscribe).toHaveBeenCalledOnce()
  })
  it('selects files only through native picker and accepts bounded chunk options', async () => {
    const f = fixture(); await f.invoke('select')
    expect(f.service.selectFile).toHaveBeenCalledWith('/chosen/fixture.psfw')
    f.invoke('start', { chunkSize: 4096 }); expect(f.service.start).toHaveBeenCalledWith({ chunkSize: 4096 })
    f.dispose()
  })
  it('production mode denies all mutating operations without invoking picker', () => {
    const f = fixture(false)
    expect(f.invoke('status')).toEqual({ enabled: false })
    for (const name of ['select', 'resume', 'cancel']) expect(() => f.invoke(name)).toThrow(/disabled/)
    expect(() => f.invoke('start', { chunkSize: 4096 })).toThrow(/disabled/)
    expect(f.picker).not.toHaveBeenCalled(); f.dispose()
  })
})
