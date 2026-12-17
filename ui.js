const get = id => document.getElementById(id)
const desktop = window.portScope
const send = desktop ? desktop.send : createDevice()
get('mode').textContent = desktop ? 'Electron · Simulator' : 'Browser · Simulator'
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
