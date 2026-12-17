import type { Action, DeviceResult, Status } from './contracts'
export function createSimulator() {
  let status: Status = 'Offline', version = '—', connectedAt = 0
  const dispatch = (action: Action): DeviceResult => {
    let reply: string
    if (action === 'connect') { status = 'Connected'; connectedAt = Date.now(); reply = 'SIM-01 ready' }
    else if (status !== 'Connected') reply = 'Connect first'
    else if (action === 'drop' || action === 'disconnect') { status = action === 'drop' ? 'Connection lost' : 'Offline'; version = '—'; reply = status }
    else if (action === 'VERSION') { version = '1.4.2'; reply = 'FW ' + version }
    else if (action === 'PING') reply = 'PONG'
    else reply = 'Unsupported command'
    return { status, version, reply }
  }
  function command(input: string): DeviceResult {
    if (status !== 'Connected') return { status, version, reply: 'Connect first' }
    const trimmed = input.trim(), [name] = trimmed.split(/\s+/, 1)
    let reply: string
    switch (name.toUpperCase()) {
      case 'PING': reply = 'PONG'; break
      case 'VERSION': version = '1.4.2'; reply = 'FW 1.4.2'; break
      case 'STATUS': reply = 'SIM-01 Connected'; break
      case 'HELP': reply = 'PING VERSION STATUS HELP INFO ECHO UPTIME'; break
      case 'INFO': reply = 'SIM-01 virtual field sensor'; break
      case 'ECHO': reply = trimmed.slice(name.length).trimStart(); break
      case 'UPTIME': reply = `UPTIME ${Math.floor((Date.now() - connectedAt) / 1000)}s`; break
      default: reply = 'ERROR Unknown command'
    }
    return { status, version, reply }
  }
  return Object.assign(dispatch, { command })
}
