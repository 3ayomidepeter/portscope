function createDevice() {
  let status = 'Offline', version = '—'
  return function dispatch(action) {
    let reply
    if (action === 'connect') {
      status = 'Connected'
      reply = 'SIM-01 ready'
    } else if (status !== 'Connected') {
      reply = 'Connect first'
    } else if (action === 'drop' || action === 'disconnect') {
      status = action === 'drop' ? 'Connection lost' : 'Offline'
      version = '—'
      reply = status
    } else if (action === 'VERSION') {
      version = '1.4.2'
      reply = 'FW ' + version
    } else if (action === 'PING') {
      reply = 'PONG'
    } else reply = 'Unsupported command'
    return {status, version, reply}
  }
}
if (typeof module !== 'undefined') module.exports = createDevice
