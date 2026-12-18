const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

test('Windows icon contains the intended PNG resolutions', () => {
  const icon = fs.readFileSync(path.join(__dirname, 'assets', 'portscope.ico'))
  assert.equal(icon.readUInt16LE(0), 0)
  assert.equal(icon.readUInt16LE(2), 1)
  const count = icon.readUInt16LE(4), sizes = []
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16, size = icon[entry] || 256, length = icon.readUInt32LE(entry + 8), offset = icon.readUInt32LE(entry + 12)
    assert.equal(icon[entry + 1] || 256, size)
    assert.ok(offset + length <= icon.length)
    assert.deepEqual(icon.subarray(offset, offset + 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    sizes.push(size)
  }
  assert.deepEqual(sizes, [16, 24, 32, 48, 64, 128, 256])
})
