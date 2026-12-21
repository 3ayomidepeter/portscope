const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { testTempRoot } = require('./scripts/test-temp.cjs')
const { createHash } = require('node:crypto')
const { notarizeDmgArtifact, notarizationCredentials } = require('./scripts/notarize-dmg.cjs')
const account = { APPLE_ID: 'test@example.invalid', APPLE_APP_SPECIFIC_PASSWORD: 'test-only', APPLE_TEAM_ID: 'ABCDEFGHIJ' }

test('DMG hook notarizes and staples before regenerating metadata from final bytes', async t => {
  const directory = fs.mkdtempSync(path.join(testTempRoot(), 'portscope-dmg-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'PortScope-0.1.0-mac-arm64.dmg')
  fs.writeFileSync(file, 'original signed DMG')
  const target = { name: 'dmg', outDir: directory }
  const packager = {}
  const event = { file, target, packager, safeArtifactName: path.basename(file), updateInfo: { sha512: 'stale', size: 1 } }
  const sequence = []
  await notarizeDmgArtifact(event, {
    platform: 'darwin', env: account,
    notarize: async options => {
      assert.equal(options.appPath, file)
      assert.equal(options.teamId, account.APPLE_TEAM_ID)
      assert.equal(options.tool, 'notarytool')
      sequence.push('notarize-and-staple')
      fs.appendFileSync(file, ' with actual stapled ticket')
    },
    createBlockmap: async (actual, actualTarget, actualPackager, name) => {
      assert.equal(actual, file)
      assert.equal(actualTarget, target)
      assert.equal(actualPackager, packager)
      assert.equal(name, path.basename(file))
      sequence.push('blockmap')
      const bytes = fs.readFileSync(file)
      return { sha512: createHash('sha512').update(bytes).digest('base64'), size: bytes.length }
    },
  })
  assert.deepEqual(sequence, ['notarize-and-staple', 'blockmap'])
  assert.equal(event.updateInfo.sha512, createHash('sha512').update(fs.readFileSync(file)).digest('base64'))
  assert.equal(event.updateInfo.size, fs.statSync(file).size)
})

test('DMG hook propagates notarization failure without publishing stale update hashes', async t => {
  const directory = fs.mkdtempSync(path.join(testTempRoot(), 'portscope-dmg-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const file = path.join(directory, 'PortScope-0.1.0-mac-x64.dmg')
  fs.writeFileSync(file, 'signed fixture')
  let blockmapCalled = false
  const event = { file, target: { name: 'dmg', outDir: directory }, packager: {}, updateInfo: { sha512: 'original' } }
  await assert.rejects(notarizeDmgArtifact(event, { platform: 'darwin', env: account,
    notarize: async () => { throw Error('Notarization rejected') },
    createBlockmap: async () => { blockmapCalled = true },
  }), /Notarization rejected/)
  assert.equal(blockmapCalled, false)
  assert.equal(event.updateInfo.sha512, 'original')
  await assert.rejects(notarizeDmgArtifact(event, { platform: 'win32', env: account }), /native macOS/)
  await notarizeDmgArtifact({ file: `${file}.blockmap` }, { platform: 'win32', env: {} })
})

test('DMG notarization uses one complete credential method and preserves the API key path', () => {
  assert.throws(() => notarizationCredentials({}), /exactly one/)
  assert.throws(() => notarizationCredentials({ APPLE_ID: account.APPLE_ID }), /Complete/)
  assert.throws(() => notarizationCredentials({ ...account, APPLE_API_KEY: 'conflict' }), /exactly one/)
  const api = { APPLE_API_KEY: '/temporary/secrets/AuthKey.p8', APPLE_API_KEY_ID: 'KEYID', APPLE_API_ISSUER: 'issuer' }
  assert.deepEqual(notarizationCredentials(api), { appleApiKey: api.APPLE_API_KEY, appleApiKeyId: 'KEYID', appleApiIssuer: 'issuer' })
})

test('installed builder completes artifact hook before publishing metadata and supports DMG notarization', () => {
  const packager = fs.readFileSync(require.resolve('app-builder-lib/out/packager'), 'utf8')
  const start = packager.indexOf('async emitArtifactBuildCompleted(event)')
  const body = packager.slice(start, packager.indexOf('async emitAppxManifestCreated', start))
  assert.match(body, /await this\.eventEmitter\.emit\("artifactBuildCompleted", event\);\s*await this\.emitArtifactCreated\(event\);/)
  const dmg = fs.readFileSync(require.resolve('dmg-builder/out/dmg'), 'utf8')
  assert.ok(dmg.indexOf('createBlockmap)(artifactPath') < dmg.indexOf('emitArtifactBuildCompleted({'))
  const publish = fs.readFileSync(require.resolve('app-builder-lib/out/publish/updateInfoBuilder'), 'utf8')
  assert.match(publish, /const customUpdateInfo = event\.updateInfo/)
  assert.match(publish, /customUpdateInfo\.sha512/)
  const notarize = fs.readFileSync(require.resolve('@electron/notarize/lib/notarytool'), 'utf8')
  assert.match(notarize, /fileExt === '\.dmg' \|\| fileExt === '\.pkg'/)
})
