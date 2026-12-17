const get = id => document.getElementById(id)
const desktop = window.portScope
const send = desktop ? desktop.send : createDevice()
get('mode').textContent = desktop ? 'Electron · Simulator' : 'Browser · Simulator'
const refresh = get('refresh')
let discovering = false
let hasDiscovery = false
if (!desktop || typeof desktop.listPorts !== 'function') {
  refresh.disabled = true
  get('discovery-status').textContent = 'Physical discovery is unavailable in browser Simulator preview.'
}
refresh.onclick = async () => {
  if (discovering || !desktop || typeof desktop.listPorts !== 'function') return
  discovering = true
  refresh.disabled = true
  get('discovery-status').textContent = 'Discovering serial ports…'
  try {
    const ports = await desktop.listPorts()
    const container = get('ports')
    container.replaceChildren()
    for (const port of ports) {
      const card = document.createElement('article')
      card.className = 'port-card'
      const title = document.createElement('strong')
      title.textContent = port.path
      card.append(title)
      for (const [label, key] of [['Name', 'friendlyName'], ['Manufacturer', 'manufacturer'], ['Vendor ID', 'vendorId'], ['Product ID', 'productId']]) {
        if (port[key]) {
          const detail = document.createElement('div')
          detail.textContent = label + ': ' + port[key]
          card.append(detail)
        }
      }
      container.append(card)
    }
    hasDiscovery = true
    get('discovery-status').textContent = ports.length ? ports.length + (ports.length === 1 ? ' serial port found.' : ' serial ports found.') : 'No serial ports found (0).'
    get('discovery-time').textContent = 'Last successful refresh: ' + new Date().toLocaleString()
  } catch {
    get('discovery-status').textContent = 'Discovery failed. Retry using Refresh Devices.' + (hasDiscovery ? ' Previous results are stale.' : '')
  } finally {
    discovering = false
    refresh.disabled = false
  }
}
const log = get('log')
get('clear').onclick = () => log.replaceChildren()
function write(message) {
  const line = document.createElement('div')
  line.textContent = new Date().toTimeString().slice(0,8) + '   ' + message
  log.append(line)
  log.scrollTop = log.scrollHeight
}
const buttons = document.querySelectorAll('[data-action]')
let online = false
for (const button of buttons) button.onclick = async () => {
  const action = button.dataset.action
  buttons.forEach(b => b.disabled = true)
  try {
    const {status,version,reply} = await send(action)
    online = status === 'Connected'
    get('status').textContent = status
    get('status').classList.toggle('live',online)
    get('version').textContent = version
    get('connect').dataset.action = online ? 'disconnect' : 'connect'
    get('connect').textContent = online ? 'Disconnect' : status === 'Connection lost' ? 'Reconnect' : 'Connect'
    write(action + '  →  ' + reply)
  } catch { write('Device request failed. Restart the app.') }
  finally { buttons.forEach(b => b.disabled = b.id !== 'connect' && !online) }
}
