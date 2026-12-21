// Test entry only; not imported by the production application. The native file
// picker is deterministic here; file reads, IPC and transfers remain genuine.
const { app, BrowserWindow, dialog } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const directory = path.resolve(process.env.PORTSCOPE_FIRMWARE_SMOKE_DIRECTORY || '')
const outputRoot = path.join(root, 'test-results', 'firmware-electron')
assert.ok(directory.startsWith(outputRoot + path.sep), 'Only an isolated firmware smoke directory is allowed')
const stage = process.env.PORTSCOPE_FIRMWARE_SMOKE_STAGE
assert.ok(['interrupt', 'resume'].includes(stage), 'Invalid firmware walkthrough stage')
const port = Number(process.env.PORTSCOPE_FIRMWARE_SMOKE_PORT)
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535)
app.setPath('userData', path.join(directory, 'profile'))
delete process.env.ELECTRON_RENDERER_URL
const packages = stage === 'interrupt' ? ['1.1.0', '1.2.0'] : ['1.2.0']
dialog.showOpenDialog = async (_window, options) => {
  assert.equal(options.title, 'Select development emulator firmware')
  const version = packages.shift()
  assert.ok(version, 'Unexpected file picker request')
  return { canceled: false, filePaths: [path.join(directory, 'fixtures', `firmware-${version}.psfw`)] }
}
let phase = 'launch'
const startedAt = Date.now()
app.on('browser-window-created', (_event, window) => {
  window.webContents.on('console-message', details => {
    if (typeof details.message === 'string' && details.message.startsWith('FIRMWARE_SMOKE:')) {
      phase = details.message.slice('FIRMWARE_SMOKE:'.length)
      console.log(`[firmware +${((Date.now() - startedAt) / 1000).toFixed(2)}s] ${phase}`)
    }
  })
  window.webContents.on('render-process-gone', (_event, details) => console.error('Firmware renderer exited', details))
  window.on('unresponsive', () => console.error(`Firmware renderer unresponsive during ${phase}`))
})
const timeout = setTimeout(() => { console.error(`Firmware Electron ${stage} timed out during ${phase}`); app.exit(1) }, 90000)
require('../out/main/index.js')

app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0]
  assert.ok(win, 'Application window missing')
  const preferences = win.webContents.getLastWebPreferences()
  assert.equal(preferences.sandbox, true)
  assert.equal(preferences.contextIsolation, true)
  assert.equal(preferences.nodeIntegration, false)
  if (win.webContents.isLoadingMainFrame()) await new Promise((resolve, reject) => {
    win.webContents.once('did-finish-load', resolve)
    win.webContents.once('did-fail-load', (_event, code, message) => reject(Error(`Renderer load failed: ${code} ${message}`)))
  })
  const run = source => win.webContents.executeJavaScript(`(async () => {
    const read = selector => document.querySelector(selector)
    const button = name => [...document.querySelectorAll('button')].find(element => element.textContent.trim() === name)
    const check = (condition, message) => { if (!condition) throw Error(message) }
    const wait = async (condition, message) => {
      console.log('FIRMWARE_SMOKE:waiting for ' + message)
      const deadline = Date.now() + 20000
      while (!await condition()) {
        if (Date.now() >= deadline) throw Error('Timed out: ' + message)
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      console.log('FIRMWARE_SMOKE:verified ' + message)
    }
    const input = (selector, value) => {
      const element = read(selector)
      check(element, 'Input missing: ' + selector)
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value)
      element.dispatchEvent(new Event('input', { bubbles: true }))
    }
    ${source}
  })()`)
  phase = 'real external emulator connection'
  const recoveredBytes = await run(`
    await wait(() => window.portScope?.firmware && read('[data-device="external-emulator"]'), 'typed bridge and React')
    check(location.protocol === 'file:', 'Application must load without a development server')
    check(typeof window.require === 'undefined', 'Renderer has unrestricted Node access')
    const initial = await window.portScope.firmware.status()
    check(initial.enabled, 'Development firmware service not enabled')
    if (${JSON.stringify(stage)} === 'resume') {
      check(initial.canResume && initial.confirmedBytes > 0, 'Durable app checkpoint not restored')
      check(document.documentElement.dataset.theme === 'light', 'Theme preference was lost on restart')
      check(read('.sidebar').classList.contains('collapsed'), 'Sidebar preference was lost on restart')
    }
    read('[data-device="external-emulator"]').click()
    await wait(() => read('#emulator-connect'), 'emulator inspector')
    input('[aria-label="Emulator port"]', ${JSON.stringify(String(port))})
    await wait(() => read('[aria-label="Emulator port"]').value === ${JSON.stringify(String(port))}, 'localhost port')
    read('#emulator-connect').click()
    await wait(() => read('#emulator-status').textContent === 'Connected' && !read('#emulator-connect').disabled, 'TCP session connected')
    read('[data-emulator-action="VERSION"]').click()
    await wait(() => read('#emulator-version').textContent === ${JSON.stringify(stage === 'interrupt' ? '1.0.0' : '1.1.0')} && !read('[data-emulator-action="VERSION"]').disabled, 'existing active version')
    read('[aria-label="Firmware updates"]').click()
    await wait(() => read('#firmware') && read('#workspace').classList.contains('firmware-active'), 'firmware workspace')
    check(read('#firmware').textContent.includes('DEVELOPMENT EMULATOR MODE'), 'Missing development isolation label')
    return initial.confirmedBytes
  `)
  if (stage === 'interrupt') {
    phase = 'complete 1.0.0 to 1.1.0 transfer'
    await run(`
      button('Choose firmware file').click()
      await wait(() => read('#firmware').textContent.includes('firmware-1.1.0.psfw') && !button('Transfer to emulator').disabled, 'verified binary package')
      button('Transfer to emulator').click()
      await wait(async () => { const status = await window.portScope.firmware.status(); check(!['error','interrupted'].includes(status.state), status.error || 'Transfer failed'); return status.state === 'completed' }, 'real binary activation')
      await wait(() => read('#firmware').textContent.includes('emulator reports firmware 1.1.0'), 'completion confirmation')
      button('Open emulator connection').click()
      await wait(() => !read('#workspace').classList.contains('firmware-active') && read('[data-emulator-action="VERSION"]') && !read('[data-emulator-action="VERSION"]').disabled, 'version action')
      read('[data-emulator-action="VERSION"]').click()
      await wait(() => read('#emulator-version').textContent === '1.1.0' && !read('[data-emulator-action="VERSION"]').disabled, 'VERSION from Python after activation')
      read('[aria-label="Firmware updates"]').click()
      await wait(() => read('#workspace').classList.contains('firmware-active') && button('Choose firmware file') && !button('Choose firmware file').disabled, 'second package picker')
      button('Choose firmware file').click()
      await wait(() => read('#firmware').textContent.includes('firmware-1.2.0.psfw') && !button('Transfer to emulator').disabled, 'next package ready')
      if (document.documentElement.dataset.theme !== 'light') read('[aria-label="Toggle theme"]').click()
      if (!read('.sidebar').classList.contains('collapsed')) read('[aria-label="Collapse navigation"]').click()
      button('Transfer to emulator').click()
    `)
    phase = 'application shutdown during incomplete 1.2.0 transfer'
    const interrupted = await run(`
      let status
      await wait(async () => { status = await window.portScope.firmware.status(); return status.state === 'transferring' && status.progress >= 40 || ['error','interrupted'].includes(status.state) }, '40 percent checkpoint')
      check(status.state === 'transferring' && status.progress < 75, 'Transfer must still be incomplete at shutdown: ' + JSON.stringify(status))
      return { state: status.state, confirmedBytes: status.confirmedBytes, totalBytes: status.totalBytes, progress: status.progress, currentVersion: status.device.firmwareVersion }
    `)
    assert.equal(interrupted.currentVersion, '1.1.0')
    fs.writeFileSync(path.join(directory, 'interrupt.json'), JSON.stringify(interrupted, null, 2) + '\n')
  } else {
    phase = 'recover persisted checkpoint after actual application restart'
    const resumed = await run(`
      button('Choose firmware file').click()
      await wait(() => read('#firmware').textContent.includes('firmware-1.2.0.psfw') && !button('Resume confirmed checkpoint').disabled, 'original package selected for recovery')
      check(button('Transfer to emulator').disabled, 'Existing transfer must not restart as a new package')
      button('Resume confirmed checkpoint').click()
      await wait(async () => { const status = await window.portScope.firmware.status(); check(!['error','interrupted'].includes(status.state), status.error || 'Resume failed'); return status.state === 'completed' }, 'resumed 1.2.0 activation')
      const complete = await window.portScope.firmware.status()
      check(complete.device.firmwareVersion === '1.2.0' && complete.progress === 100 && !complete.canResume, 'Incorrect completed state')
      check(complete.events.some(event => event.message.startsWith('Resuming from ')), 'No confirmed device checkpoint was used')
      button('Open emulator connection').click()
      await wait(() => !read('#workspace').classList.contains('firmware-active') && read('[data-emulator-action="VERSION"]') && !read('[data-emulator-action="VERSION"]').disabled, 'external terminal after resume')
      read('[data-emulator-action="VERSION"]').click()
      await wait(() => read('#emulator-version').textContent === '1.2.0' && !read('[data-emulator-action="VERSION"]').disabled, 'independent VERSION after resume')
      read('[data-emulator-action="PING"]').click()
      await wait(() => read('#log').textContent.includes('PONG') && !read('[data-emulator-action="PING"]').disabled, 'text PING remains working')
      const simulator = [...document.querySelectorAll('.explorer button.device')].find(row => row.textContent.includes('SIM-01'))
      simulator.click()
      await wait(() => read('#connect'), 'built-in simulator selection')
      read('#connect').click()
      await wait(() => read('#status').textContent === 'Connected' && !read('#connect').disabled, 'built-in simulator preserved')
      read('[data-action="VERSION"]').click()
      await wait(() => read('#version').textContent === '1.4.2' && !read('#connect').disabled, 'built-in firmware unchanged')
      return { state: complete.state, confirmedBytes: complete.confirmedBytes, totalBytes: complete.totalBytes, firmwareVersion: complete.device.firmwareVersion, wireTx: complete.txBytes, wireRx: complete.rxBytes, events: complete.events }
    `)
    fs.writeFileSync(path.join(directory, 'resume.json'), JSON.stringify({ ...resumed, recoveredBytes }, null, 2) + '\n')
  }
  assert.equal(packages.length, 0, 'Expected file selections were not exercised')
  console.log(`Firmware Electron ${stage} UI assertions passed; awaiting natural application shutdown`)
  // Retain the watchdog until the process really quits. The host waits for its
  // exit code before launching the next process; no CDP session is left open.
  app.once('will-quit', () => clearTimeout(timeout))
  win.close()
  if (process.platform === 'darwin') app.quit()
}).catch(error => {
  clearTimeout(timeout)
  console.error(`Firmware Electron ${stage} failed during ${phase}:`, error)
  app.exit(1)
})
