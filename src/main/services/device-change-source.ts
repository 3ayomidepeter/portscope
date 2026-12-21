/** Windows broadcasts this message when its device tree changes. */
export const WM_DEVICECHANGE = 0x0219
const changes = new Set([0x0007, 0x0018, 0x8000, 0x8004])

/** Narrow injectable subset of BrowserWindow; this module never opens a device. */
export interface DeviceChangeWindow {
  isDestroyed(): boolean
  isWindowMessageHooked(message: number): boolean
  hookWindowMessage(message: number, callback: (wParam: Buffer, lParam: Buffer) => void): void
  unhookWindowMessage(message: number): void
  once(event: 'closed', listener: () => void): unknown
  removeListener(event: 'closed', listener: () => void): unknown
}

/**
 * A hint to rediscover, never evidence that a particular port arrived or left.
 * DBT_DEVNODES_CHANGED is broadcast without registering native device handles.
 * Do not dereference lParam: it can contain an unmanaged Windows pointer.
 * The monitor owns debounce and a periodic fallback for missed notifications.
 */
export function attachDeviceChangeListener(
  window: DeviceChangeWindow,
  listener: () => void,
  platform: NodeJS.Platform = process.platform,
): (() => void) | undefined {
  if (platform !== 'win32') return undefined
  try {
    // Electron allows one callback per message. Never replace another owner.
    if (window.isDestroyed() || window.isWindowMessageHooked(WM_DEVICECHANGE)) return undefined
  } catch { return undefined }

  let active = true
  let hooked = false
  const handleMessage = (wParam: Buffer) => {
    if (!active || !Buffer.isBuffer(wParam) || (wParam.length !== 4 && wParam.length !== 8)) return
    // WPARAM is pointer-sized; a nonzero upper DWORD is not one of our events.
    if (wParam.length === 8 && wParam.readUInt32LE(4) !== 0) return
    if (changes.has(wParam.readUInt32LE(0))) listener()
  }
  const dispose = () => {
    if (!active) return
    active = false
    window.removeListener('closed', dispose)
    // A closed BrowserWindow has already destroyed its native message hooks.
    if (hooked && !window.isDestroyed()) window.unhookWindowMessage(WM_DEVICECHANGE)
    hooked = false
  }
  try {
    window.hookWindowMessage(WM_DEVICECHANGE, handleMessage)
    hooked = true
    window.once('closed', dispose)
    return dispose
  } catch {
    dispose()
    return undefined
  }
}
