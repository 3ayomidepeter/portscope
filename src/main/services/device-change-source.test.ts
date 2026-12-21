import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { attachDeviceChangeListener, type DeviceChangeWindow, WM_DEVICECHANGE } from './device-change-source'

function createWindow() {
  const events = new EventEmitter()
  const hooks = new Map<number, (wParam: Buffer, lParam: Buffer) => void>()
  let destroyed = false
  const window: DeviceChangeWindow = {
    isDestroyed: vi.fn(() => destroyed),
    isWindowMessageHooked: vi.fn(message => hooks.has(message)),
    hookWindowMessage: vi.fn((message, callback) => { hooks.set(message, callback) }),
    unhookWindowMessage: vi.fn(message => { hooks.delete(message) }),
    once: vi.fn((event, listener) => events.once(event, listener)),
    removeListener: vi.fn((event, listener) => events.removeListener(event, listener)),
  }
  const close = () => { destroyed = true; hooks.clear(); events.emit('closed') }
  return { window, hooks, events, close }
}

function parameter(value: number, bytes = 8): Buffer {
  const result = Buffer.alloc(bytes)
  result.writeUInt32LE(value)
  return result
}

describe('Windows device-change notification source', () => {
  it('forwards documented rescan hints without reading lParam or allocating device handles', () => {
    const { window, hooks } = createWindow()
    const notify = vi.fn()
    const dispose = attachDeviceChangeListener(window, notify, 'win32')
    expect(dispose).toBeTypeOf('function')
    expect(window.hookWindowMessage).toHaveBeenCalledWith(WM_DEVICECHANGE, expect.any(Function))
    for (const event of [0x0007, 0x0018, 0x8000, 0x8004]) {
      hooks.get(WM_DEVICECHANGE)!(parameter(event), Buffer.alloc(0))
    }
    hooks.get(WM_DEVICECHANGE)!(parameter(0x0007, 4), Buffer.alloc(0))
    expect(notify).toHaveBeenCalledTimes(5)
    dispose!()
  })

  it('ignores unknown events and invalid pointer-sized WPARAM data', () => {
    const { window, hooks } = createWindow()
    const notify = vi.fn()
    const dispose = attachDeviceChangeListener(window, notify, 'win32')!
    const callback = hooks.get(WM_DEVICECHANGE)!
    for (const event of [0, 0x0017, 0x0019, 0x8001, 0x8002, 0x8003, 0x8005, 0xffff]) callback(parameter(event), Buffer.alloc(0))
    for (const bytes of [0, 1, 2, 3, 5, 7, 9, 16]) callback(Buffer.alloc(bytes), Buffer.alloc(0))
    const overflow = parameter(0x0007)
    overflow.writeUInt32LE(1, 4)
    callback(overflow, Buffer.alloc(0))
    callback(undefined as unknown as Buffer, Buffer.alloc(0))
    expect(notify).not.toHaveBeenCalled()
    dispose()
  })

  it('removes only its own message hook and closed listener; disposal is idempotent', () => {
    const { window, hooks, events } = createWindow()
    const unrelated = vi.fn()
    hooks.set(0x0010, unrelated)
    events.on('closed', unrelated)
    const notify = vi.fn()
    const dispose = attachDeviceChangeListener(window, notify, 'win32')!
    const lateCallback = hooks.get(WM_DEVICECHANGE)!
    expect(events.listenerCount('closed')).toBe(2)
    dispose()
    dispose()
    lateCallback(parameter(0x0007), Buffer.alloc(0))
    expect(notify).not.toHaveBeenCalled()
    expect(window.unhookWindowMessage).toHaveBeenCalledExactlyOnceWith(WM_DEVICECHANGE)
    expect(hooks.get(0x0010)).toBe(unrelated)
    expect(events.listeners('closed')).toEqual([unrelated])
  })

  it('cleans up when the window is destroyed without accessing destroyed native hooks', () => {
    const { window, hooks, events, close } = createWindow()
    const notify = vi.fn()
    const dispose = attachDeviceChangeListener(window, notify, 'win32')!
    const lateCallback = hooks.get(WM_DEVICECHANGE)!
    close()
    dispose()
    lateCallback(parameter(0x8004), Buffer.alloc(0))
    expect(notify).not.toHaveBeenCalled()
    expect(window.unhookWindowMessage).not.toHaveBeenCalled()
    expect(events.listenerCount('closed')).toBe(0)
  })

  it('preserves an existing WM_DEVICECHANGE owner and requests polling fallback', () => {
    const { window, hooks, events } = createWindow()
    const existing = vi.fn()
    hooks.set(WM_DEVICECHANGE, existing)
    expect(attachDeviceChangeListener(window, vi.fn(), 'win32')).toBeUndefined()
    expect(hooks.get(WM_DEVICECHANGE)).toBe(existing)
    expect(window.hookWindowMessage).not.toHaveBeenCalled()
    expect(window.unhookWindowMessage).not.toHaveBeenCalled()
    expect(events.listenerCount('closed')).toBe(0)
  })

  it.each(['darwin', 'linux'] as const)('does not call Windows APIs on %s', platform => {
    const { window } = createWindow()
    expect(attachDeviceChangeListener(window, vi.fn(), platform)).toBeUndefined()
    for (const method of Object.values(window)) expect(method).not.toHaveBeenCalled()
  })

  it('returns polling fallback when the window is already destroyed or the native hook fails', () => {
    const closed = createWindow()
    closed.close()
    expect(attachDeviceChangeListener(closed.window, vi.fn(), 'win32')).toBeUndefined()
    expect(closed.window.hookWindowMessage).not.toHaveBeenCalled()
    const unavailable = createWindow()
    vi.mocked(unavailable.window.hookWindowMessage).mockImplementation(() => { throw Error('Native hook unavailable') })
    expect(attachDeviceChangeListener(unavailable.window, vi.fn(), 'win32')).toBeUndefined()
    expect(unavailable.window.unhookWindowMessage).not.toHaveBeenCalled()
    expect(unavailable.events.listenerCount('closed')).toBe(0)
  })

  it('rolls back its hook if closed-listener registration fails', () => {
    const { window, hooks } = createWindow()
    vi.mocked(window.once).mockImplementation(() => { throw Error('Window closed during registration') })
    expect(attachDeviceChangeListener(window, vi.fn(), 'win32')).toBeUndefined()
    expect(hooks.has(WM_DEVICECHANGE)).toBe(false)
    expect(window.unhookWindowMessage).toHaveBeenCalledExactlyOnceWith(WM_DEVICECHANGE)
  })
})
