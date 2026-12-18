const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const yaml = require('js-yaml')
const { createReleaseServer } = require('./scripts/local-release-server.cjs')

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portscope-update-server-'))
  const name = 'PortScope-0.1.1-win-x64-setup.exe'
  const bytes = Buffer.alloc(300000, 73)
  const metadata = { version: '0.1.1', files: [{ url: name, size: bytes.length, sha512: crypto.createHash('sha512').update(bytes).digest('base64') }], path: name }
  fs.writeFileSync(path.join(dir, name), bytes)
  fs.writeFileSync(path.join(dir, 'latest.yml'), yaml.dump(metadata))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, name, bytes, metadata }
}

async function serverFixture(t) {
  const files = fixture(t)
  const server = createReleaseServer({ releaseDir: files.dir })
  const url = await server.start()
  t.after(() => server.close())
  return { ...files, server, url }
}

test('loopback server serves generated metadata and original bytes without rewriting the release', async t => {
  const { url, name, bytes, metadata } = await serverFixture(t)
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.deepEqual(yaml.load(await (await fetch(`${url}/good/latest.yml`)).text()), metadata)
  assert.deepEqual(Buffer.from(await (await fetch(`${url}/good/${name}`)).arrayBuffer()), bytes)
})

test('loopback server provides equal, older, malformed and missing metadata cases', async t => {
  const { url } = await serverFixture(t)
  assert.equal(yaml.load(await (await fetch(`${url}/equal/latest.yml`)).text()).version, '0.1.0')
  assert.equal(yaml.load(await (await fetch(`${url}/older/latest.yml`)).text()).version, '0.0.9')
  const malformed = await (await fetch(`${url}/malformed/latest.yml`)).text()
  assert.throws(() => yaml.load(malformed))
  assert.equal((await fetch(`${url}/missing/latest.yml`)).status, 404)
})

test('corruption changes only served bytes and interruption fails the body read', async t => {
  const { url, name, dir, bytes } = await serverFixture(t)
  const corrupted = Buffer.from(await (await fetch(`${url}/corrupt/${name}`)).arrayBuffer())
  assert.notDeepEqual(corrupted, bytes)
  assert.deepEqual(fs.readFileSync(path.join(dir, name)), bytes)
  await assert.rejects(async () => (await fetch(`${url}/interrupted/${name}`)).arrayBuffer())
})

test('loopback server rejects unrelated files, unexpected routes and non-GET requests', async t => {
  const { url } = await serverFixture(t)
  assert.equal((await fetch(`${url}/good/package.json`)).status, 404)
  assert.equal((await fetch(`${url}/good/%2e%2e%2fpackage.json`)).status, 404)
  assert.equal((await fetch(`${url}/unknown/latest.yml`)).status, 404)
  assert.equal((await fetch(`${url}/good/latest.yml`, { method: 'POST' })).status, 404)
})

test('loopback server fails closed for metadata paths outside its release directory', t => {
  const { dir, metadata } = fixture(t)
  assert.throws(() => createReleaseServer({ releaseDir: dir, metadataName: '../latest.yml' }), /basename/)
  fs.writeFileSync(path.join(dir, 'latest.yml'), yaml.dump({ ...metadata, files: [{ ...metadata.files[0], url: '../outside.exe' }] }))
  assert.throws(() => createReleaseServer({ releaseDir: dir }), /basename/)
})
