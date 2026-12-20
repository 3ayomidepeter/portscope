const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { EventEmitter } = require('node:events')
const { pathToFileURL, fileURLToPath } = require('node:url')
const { loadLocalPage } = require('./scripts/update-e2e-page.cjs')

function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir())
  const directory = fs.mkdtempSync(path.join(parent, 'portscope-page-load-'))
  const file = path.join(directory, 'local page #1.html')
  fs.writeFileSync(file, '<!doctype html><title>Local test</title>')
  t.after(() => {
    const resolved = fs.realpathSync(directory)
    assert.equal(path.dirname(resolved), parent)
    assert.ok(path.basename(resolved).startsWith('portscope-page-load-'))
    fs.rmSync(resolved, { recursive: true })
  })
  const contents = new EventEmitter()
  let stopped = 0, loaded = 0, currentURL = ''
  contents.isDestroyed = () => false
  contents.getURL = () => currentURL
  contents.stop = () => { stopped++ }
  const window = { webContents: contents, async loadURL(url) { loaded++; currentURL = url } }
  return { file, directory, contents, window, stopped: () => stopped, loaded: () => loaded }
}

test('local Electron page helper uses canonical file URLs and cleans its load listeners', async t => {
  const { file, contents, window, loaded, stopped } = fixture(t)
  const existing = () => {}
  const processEvents = new EventEmitter()
  processEvents.getAppMetrics = () => [{ pid: 42, type: 'Tab', cpu: { percentCPUUsage: 1.5 }, memory: { workingSetSize: 1200 }, unrelated: 'do not record' }]
  window.isVisible = () => true
  window.isFocused = () => false
  contents.getOSProcessId = () => 42
  contents.isLoadingMainFrame = () => false
  contents.on('did-finish-load', existing)
  const result = await loadLocalPage(window, file, 'Fixture page', { processEvents })
  assert.equal(result.url, pathToFileURL(fs.realpathSync(file)).href)
  assert.equal(fileURLToPath(result.url), fs.realpathSync(file))
  assert.match(result.url, /local%20page%20%231\.html$/)
  assert.equal(loaded(), 1)
  assert.equal(stopped(), 0)
  assert.deepEqual(contents.eventNames(), ['did-finish-load'])
  assert.equal(contents.listeners('did-finish-load')[0], existing)
  const startup = JSON.parse(result.events.find(item => item.event === 'process-state').detail)
  assert.deepEqual(startup, { phase: 'before-load', visible: true, focused: false, rendererPid: 42, loadingMainFrame: false, processes: [{ pid: 42, type: 'Tab', percentCPUUsage: 1.5, workingSetSize: 1200 }] })
  assert.deepEqual(processEvents.eventNames(), [])
})

test('local Electron page helper rejects missing or non-file pages before loading', async t => {
  const { file, directory, window, loaded, contents } = fixture(t)
  await assert.rejects(loadLocalPage(window, path.join(directory, 'missing.html'), 'Missing'), /ENOENT/)
  await assert.rejects(loadLocalPage(window, directory, 'Directory'), /regular local HTML file/)
  await assert.rejects(loadLocalPage(window, file, 'Invalid budget', { timeoutMs: 21000 }), /startup|budget/)
  assert.equal(loaded(), 0)
  assert.deepEqual(contents.eventNames(), [])
})

test('local Electron page helper preserves load errors with bounded renderer diagnostics', async t => {
  const { file, window, contents, stopped } = fixture(t)
  window.loadURL = async () => {
    for (let index = 0; index < 30; index++) contents.emit('console-message', {}, { level: 'error', message: 'x'.repeat(2000) })
    contents.emit('console-message', { level: 'error', message: 'Current event details', lineNumber: 4, sourceId: 'current.js' })
    contents.emit('console-message', {}, 3, 'Legacy event positions', 7, 'legacy.js')
    throw Error('ERR_FAILED (-2)')
  }
  await assert.rejects(loadLocalPage(window, file, 'Failed page'), error => {
    assert.match(error.message, /ERR_FAILED \(-2\)/)
    assert.match(error.message, /file:\/\//)
    assert.ok(error.diagnostics.events.length <= 20)
    assert.ok(error.diagnostics.events.every(item => item.detail.length <= 1000))
    assert.equal(error.diagnostics.size, fs.statSync(file).size)
    const current = error.diagnostics.events.find(item => item.detail.includes('Current event details'))
    const legacy = error.diagnostics.events.find(item => item.detail.includes('Legacy event positions'))
    assert.deepEqual(JSON.parse(current.detail), { level: 'error', message: 'Current event details', line: 4, source: 'current.js' })
    assert.deepEqual(JSON.parse(legacy.detail), { level: 3, message: 'Legacy event positions', line: 7, source: 'legacy.js' })
    assert.ok(error.diagnostics.events.some(item => item.event === 'process-state' && JSON.parse(item.detail).phase === 'load-failed'))
    return true
  })
  assert.equal(stopped(), 1)
  assert.deepEqual(contents.eventNames(), [])
})

test('renderer and preload failures abort local loads and remove process listeners', async t => {
  for (const event of ['render-process-gone', 'preload-error']) {
    const { file, window, contents, stopped } = fixture(t)
    const processEvents = new EventEmitter()
    window.loadURL = () => {
      if (event === 'render-process-gone') contents.emit(event, {}, { reason: 'crashed', exitCode: 1 })
      else contents.emit(event, {}, 'preload.js', Error('Preload unavailable'))
      return new Promise(() => {})
    }
    await assert.rejects(loadLocalPage(window, file, 'Crashed page', { processEvents }), /Renderer exited|Preload failed/)
    assert.equal(stopped(), 1)
    assert.deepEqual(contents.eventNames(), [])
    assert.deepEqual(processEvents.eventNames(), [])
  }
})

test('local page startup timeout fails once, stops navigation and never retries', async t => {
  const { file, window, contents, stopped } = fixture(t)
  let attempts = 0
  window.loadURL = () => { attempts++; return new Promise(() => {}) }
  await assert.rejects(loadLocalPage(window, file, 'Stalled page', { timeoutMs: 10 }), /explicit 10ms load limit/)
  assert.equal(attempts, 1)
  assert.equal(stopped(), 1)
  assert.deepEqual(contents.eventNames(), [])
})
