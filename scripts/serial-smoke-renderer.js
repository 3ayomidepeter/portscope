/* global serialFixture */
const state = document.querySelector('#state')
const connect = document.querySelector('#connect')
const disconnect = document.querySelector('#disconnect')
const send = document.querySelector('#send')
let current = 'disconnected', busy = false
function render(value = current) {
  current = value
  state.textContent = value
  connect.disabled = busy || ['connected', 'connecting', 'disconnecting'].includes(value)
  disconnect.disabled = busy || value === 'disconnected'
  send.disabled = busy || value !== 'connected'
}
async function operate(action) {
  busy = true
  document.querySelector('#error').textContent = ''
  render()
  try { await action() } catch (error) { document.querySelector('#error').textContent = error.message }
  finally { busy = false; render(await serialFixture.status()) }
}
connect.addEventListener('click', () => operate(() => serialFixture.connect()))
disconnect.addEventListener('click', () => operate(() => serialFixture.disconnect()))
document.querySelector('#terminal').addEventListener('submit', event => {
  event.preventDefault()
  if (send.disabled) return
  void operate(async () => {
    const result = await serialFixture.command(document.querySelector('#command').value)
    document.querySelector('#reply').textContent = result.reply
  })
})
const unsubscribe = serialFixture.onState(render)
void serialFixture.status().then(render)
window.addEventListener('beforeunload', unsubscribe, { once: true })
