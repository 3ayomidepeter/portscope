import type { Action, DeviceResult, Status } from './contracts'
export function createSimulator() {
  let status: Status = 'Offline', version = '—'
  return (action: Action): DeviceResult => {
    let reply: string
    if (action === 'connect') { status = 'Connected'; reply = 'SIM-01 ready' }
    else if (status !== 'Connected') reply = 'Connect first'
    else if (action === 'drop' || action === 'disconnect') { status = action === 'drop' ? 'Connection lost' : 'Offline'; version = '—'; reply = status }
    else if (action === 'VERSION') { version = '1.4.2'; reply = 'FW ' + version }
    else if (action === 'PING') reply = 'PONG'
    else reply = 'Unsupported command'
    return { status, version, reply }
  }
}
