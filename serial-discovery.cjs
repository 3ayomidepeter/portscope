// Load the native binding only when discovery is requested, so a missing binding
// never prevents the simulator from starting. No ports are opened here.
function createSerialDiscovery(list = () => require('serialport').SerialPort.list()) {
  let pending
  return function listPorts() {
    if (pending) return pending
    pending = Promise.resolve().then(list).then(ports => {
      if (!Array.isArray(ports)) throw new Error('Invalid port list')
      const seen = new Set()
      return ports.flatMap(port => {
        if (!port || typeof port.path !== 'string' || !port.path.trim() || seen.has(port.path)) return []
        seen.add(port.path)
        const result = { path: port.path }
        for (const key of ['manufacturer', 'vendorId', 'productId', 'friendlyName']) {
          if (typeof port[key] === 'string' && port[key]) result[key] = port[key]
        }
        return [result]
      })
    }).finally(() => { pending = undefined })
    return pending
  }
}
module.exports = createSerialDiscovery
