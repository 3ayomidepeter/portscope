import { describe, expect, it, vi } from 'vitest'
import { registerDiscoveryIpc } from './discovery'
import type { DeviceSnapshot, DiscoveryResult } from '../../shared/contracts'

describe('read-only discovery IPC', () => {
  it('validates the main frame and rejects every payload on both narrow entry points', async () => {
    const handlers = new Map<string, (event: { senderFrame: unknown }, ...args: unknown[]) => unknown>()
    const ipc = { handle: (channel: string, listener: (event: { senderFrame: unknown }, ...args: unknown[]) => unknown) => { handlers.set(channel, listener) }, removeHandler: vi.fn() }
    const mainFrame = {}, discover = vi.fn<() => Promise<DiscoveryResult>>().mockResolvedValue({ ports: [], providers: [], partial: false, completedAt: '2026-01-01T00:00:00Z' })
    const dispose = registerDiscoveryIpc(ipc, { mainFrame }, discover)
    for (const channel of ['ports:list', 'ports:discover']) {
      const handler = handlers.get(channel)!
      for (const senderFrame of [{}, null, undefined]) await expect(handler({ senderFrame })).rejects.toThrow('Invalid request')
      for (const payload of ['Get-CimInstance', { command: 'anything' }, null, undefined]) await expect(handler({ senderFrame: mainFrame }, payload)).rejects.toThrow('Invalid request')
    }
    expect(discover).not.toHaveBeenCalled()
    await expect(handlers.get('ports:list')!({ senderFrame: mainFrame })).resolves.toEqual([])
    await expect(handlers.get('ports:discover')!({ senderFrame: mainFrame })).resolves.toMatchObject({ ports: [], partial: false })
    dispose()
    expect(ipc.removeHandler.mock.calls).toEqual([['ports:discover'], ['ports:list']])
  })

  it('validates cached snapshot requests without triggering another hardware scan', async () => {
    const handlers = new Map<string, (event: { senderFrame: unknown }, ...args: unknown[]) => unknown>()
    const ipc = { handle: (channel: string, handler: (event: { senderFrame: unknown }, ...args: unknown[]) => unknown) => { handlers.set(channel, handler) }, removeHandler: vi.fn() }
    const snapshot: DeviceSnapshot = { revision: 0, ports: [], providers: [], partial: false, completedAt: '', stalePaths: [], events: [], monitoring: 'polling' }
    const mainFrame = {}, discover = vi.fn<() => Promise<DiscoveryResult>>()
    const monitoring = { snapshot: vi.fn(() => snapshot), subscribe: vi.fn(() => vi.fn()) }
    registerDiscoveryIpc(ipc, { mainFrame }, discover, monitoring)
    const handler = handlers.get('ports:snapshot')!
    for (const senderFrame of [{}, null, undefined]) expect(() => handler({ senderFrame })).toThrow('Invalid request')
    for (const payload of [null, undefined, {}, 'COM13']) expect(() => handler({ senderFrame: mainFrame }, payload)).toThrow('Invalid request')
    expect(handler({ senderFrame: mainFrame })).toEqual(snapshot)
    expect(monitoring.snapshot).toHaveBeenCalledOnce()
    expect(discover).not.toHaveBeenCalled()
  })

  it('pushes changes only to the owned live window and removes its subscription and handlers on shutdown', () => {
    let listener!: (snapshot: DeviceSnapshot) => void
    const unsubscribe = vi.fn(), mainFrame = {}, contents = { mainFrame, send: vi.fn(), isDestroyed: vi.fn(() => false) }
    const snapshot: DeviceSnapshot = { revision: 1, ports: [], providers: [], partial: false, completedAt: '2026-01-01T00:00:00Z', stalePaths: [], events: [], monitoring: 'native' }
    const ipc = { handle: vi.fn(), removeHandler: vi.fn() }
    const dispose = registerDiscoveryIpc(ipc, contents, vi.fn(), { snapshot: () => snapshot, subscribe: callback => { listener = callback; return unsubscribe } })
    listener(snapshot)
    expect(contents.send).toHaveBeenCalledExactlyOnceWith('ports:changed', snapshot)
    contents.isDestroyed.mockReturnValue(true)
    listener(snapshot)
    expect(contents.send).toHaveBeenCalledOnce()
    dispose()
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(ipc.removeHandler.mock.calls).toEqual([['ports:discover'], ['ports:list'], ['ports:snapshot']])
  })
})
