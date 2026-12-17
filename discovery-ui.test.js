const test = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const fs = require('node:fs')

function setup(listPorts) {
  const elements = new Map()
  function element(id = '') {
    return { id, textContent: '', disabled: false, children: [], dataset: {}, classList: { toggle() {} },
      append(child) { this.children.push(child) }, replaceChildren() { this.children = []; this.textContent = '' } }
  }
  for (const id of ['mode', 'refresh', 'discovery-status', 'discovery-time', 'ports', 'log', 'clear']) elements.set(id, element(id))
  const document = { getElementById: id => elements.get(id), createElement: () => element(), querySelectorAll: () => [] }
  vm.runInNewContext(fs.readFileSync('ui.js', 'utf8'), { document, window: listPorts ? { portScope: { send() {}, listPorts } } : {}, createDevice: () => () => {} })
  return elements
}

test('discovery displays text safely, preserves stale results on failure and recovers', async () => {
  let call = 0, finish
  const elements = setup(() => {
    call++
    if (call === 1) return new Promise(resolve => { finish = resolve })
    if (call === 2) return Promise.reject(new Error('failure'))
    return Promise.resolve([])
  })
  const refresh = elements.get('refresh')
  const first = refresh.onclick()
  assert.equal(refresh.disabled, true)
  await refresh.onclick()
  assert.equal(call, 1)
  finish([{ path: '<img src=x>', manufacturer: '<b>maker</b>' }])
  await first
  assert.equal(elements.get('ports').children[0].children[0].textContent, '<img src=x>')
  assert.match(elements.get('discovery-status').textContent, /1 serial port/)
  const time = elements.get('discovery-time').textContent
  await refresh.onclick()
  assert.match(elements.get('discovery-status').textContent, /failed.*stale/i)
  assert.equal(elements.get('discovery-time').textContent, time)
  assert.equal(elements.get('ports').children.length, 1)
  await refresh.onclick()
  assert.match(elements.get('discovery-status').textContent, /No serial ports/)
  assert.equal(elements.get('ports').children.length, 0)
})

test('browser preview labels simulator and disables discovery', () => {
  const elements = setup()
  assert.match(elements.get('mode').textContent, /Browser.*Simulator/)
  assert.equal(elements.get('refresh').disabled, true)
  assert.match(elements.get('discovery-status').textContent, /unavailable/)
})
