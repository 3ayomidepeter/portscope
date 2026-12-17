const test = require('node:test')
const assert = require('node:assert/strict')
const createDiscovery = require('./serial-discovery.cjs')

test('returns multiple ports with only permitted metadata', async () => {
  const list = createDiscovery(async () => [
    { path: 'COM1', manufacturer: 'Maker', vendorId: '1234', productId: 'abcd', friendlyName: 'Adapter', serialNumber: 'private' },
    { path: 'COM2', manufacturer: 'Other' }
  ])
  assert.deepEqual(await list(), [
    { path: 'COM1', manufacturer: 'Maker', vendorId: '1234', productId: 'abcd', friendlyName: 'Adapter' },
    { path: 'COM2', manufacturer: 'Other' }
  ])
})
test('handles empty and missing metadata and removes duplicate or invalid paths', async () => {
  assert.deepEqual(await createDiscovery(async () => [])(), [])
  const list = createDiscovery(async () => [{ path: '/dev/a', manufacturer: null }, { path: '/dev/a' }, {}, null, { path: '' }])
  assert.deepEqual(await list(), [{ path: '/dev/a' }])
})
test('recovers after loading or listing failure', async () => {
  let calls = 0
  const list = createDiscovery(() => { if (++calls === 1) throw new Error('native module unavailable'); return [{ path: 'COM3' }] })
  await assert.rejects(list(), /native module unavailable/)
  assert.deepEqual(await list(), [{ path: 'COM3' }])
})
test('coalesces overlapping requests and permits subsequent refresh', async () => {
  let resolve, calls = 0
  const list = createDiscovery(() => { calls++; return new Promise(done => { resolve = done }) })
  const first = list(), second = list()
  await Promise.resolve()
  assert.equal(calls, 1)
  resolve([])
  assert.deepEqual(await Promise.all([first, second]), [[], []])
  const next = list()
  await Promise.resolve()
  assert.equal(calls, 2)
  resolve([])
  await next
})
