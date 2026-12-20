const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createCdpClient } = require('./scripts/packaged-smoke-cdp.cjs')

function socket() {
  const value = new EventEmitter()
  value.addEventListener = value.on.bind(value)
  value.removeEventListener = value.removeListener.bind(value)
  value.sent = []
  value.send = data => value.sent.push(JSON.parse(data))
  return value
}

test('packaged smoke CDP matches replies and cleans all request listeners', async () => {
  const ws = socket(), events = [], call = createCdpClient(ws, { onEvent: (event, details) => events.push({ event, ...details }) })
  const result = call('Runtime.evaluate', { expression: '1' })
  ws.emit('message', { data: JSON.stringify({ id: 999, result: 'unrelated' }) })
  ws.emit('message', { data: JSON.stringify({ id: ws.sent[0].id, result: { value: 1 } }) })
  assert.deepEqual(await result, { value: 1 })
  assert.deepEqual(ws.eventNames(), [])
  assert.deepEqual(events.map(item => item.event), ['cdp-call-start', 'cdp-call-complete'])
  assert.equal(events[1].method, 'Runtime.evaluate')
  assert.ok(events[1].durationMs >= 0)
})

test('packaged smoke CDP rejects pending calls when target closes without waiting for timeout', async () => {
  const ws = socket(), call = createCdpClient(ws)
  const pending = call('Runtime.evaluate', { expression: 'window.close()' })
  ws.emit('close', { code: 1001, wasClean: true, reason: 'target closed' })
  await assert.rejects(pending, /CDP connection closed during Runtime.evaluate.*1001.*target closed/)
  assert.deepEqual(ws.eventNames(), [])
})

test('packaged smoke CDP reports socket and send failures and cleans request listeners', async () => {
  const ws = socket(), call = createCdpClient(ws)
  const pending = call('Runtime.evaluate')
  ws.emit('error', { message: 'Connection reset' })
  await assert.rejects(pending, /Connection reset/)
  assert.deepEqual(ws.eventNames(), [])
  ws.send = () => { throw Error('Socket already closed') }
  await assert.rejects(call('Runtime.evaluate'), /Socket already closed/)
  assert.deepEqual(ws.eventNames(), [])
})

test('packaged smoke CDP retains timeout failures and releases listeners', async () => {
  const ws = socket(), call = createCdpClient(ws, { timeoutMs: 5 })
  await assert.rejects(call('Runtime.evaluate'), /CDP timeout: Runtime.evaluate/)
  assert.deepEqual(ws.eventNames(), [])
})
