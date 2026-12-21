// Real UI -> preload -> IPC -> manager -> line session -> TCP -> Python walkthrough.
// No physical ports, USB interfaces, updates or installers are opened by this test.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { startEmulator } = require('./python-emulator.cjs')

const output = path.resolve(__dirname, '../out/emulator-smoke')
const startedAt = Date.now()
fs.mkdirSync(output, { recursive: true })
app.setPath('userData', fs.mkdtempSync(path.join(output, 'profile-')))
delete process.env.ELECTRON_RENDERER_URL
let phase = 'startup', emulator
async function traceRequest(command, reply) {
  const deadline = Date.now() + 5000
  while (!emulator.events.some(event => event.command === command && event.reply === reply)) {
    if (Date.now() >= deadline) throw Error(`Independent Python trace did not confirm ${command}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
const timeout = setTimeout(() => { console.error(`Emulator smoke timed out during ${phase}`); app.exit(1) }, 90000)
require('../out/main/index.js')

app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0]
  assert.ok(win, 'Application window missing')
  const security = win.webContents.getLastWebPreferences()
  assert.equal(security.sandbox, true)
  assert.equal(security.contextIsolation, true)
  assert.equal(security.nodeIntegration, false)
  if (win.webContents.isLoadingMainFrame()) await new Promise((resolve, reject) => {
    win.webContents.once('did-finish-load', resolve)
    win.webContents.once('did-fail-load', (_event, code, message) => reject(Error(`Renderer load failed: ${code} ${message}`)))
  })
  const run = source => win.webContents.executeJavaScript(`(async () => {
    const read = selector => document.querySelector(selector)
    const check = (value, message) => { if (!value) throw Error(message) }
    const wait = async (condition, message) => {
      const deadline = Date.now() + 15000
      while (!condition()) {
        if (Date.now() >= deadline) throw Error('Timed out: ' + message)
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    const input = (selector, value) => {
      const element = read(selector)
      check(element, 'Missing input: ' + selector)
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value)
      element.dispatchEvent(new Event('input', { bubbles: true }))
    }
    ${source}
  })()`)
  phase = 'Python process startup'
  emulator = await startEmulator()
  const firstPid = emulator.pid, port = emulator.port, marker = `electron-python-${randomUUID()}`
  console.log(`Emulator smoke: separate Python PID ${firstPid}, localhost port ${port}`)
  phase = 'UI connection and real commands'
  await run(`
    await wait(() => read('#connect') && window.portScope?.externalEmulator, 'React and typed preload')
    check(location.protocol === 'file:', 'Renderer must use the local build')
    check(typeof window.require === 'undefined', 'Renderer must not have Node access')
    read('#connect').click()
    await wait(() => read('#status').textContent === 'Connected' && !read('#connect').disabled, 'built-in simulator connection')
    read('[data-action="VERSION"]').click()
    await wait(() => read('#version').textContent === '1.4.2' && !read('#connect').disabled, 'built-in VERSION')
    read('[data-device="external-emulator"]').click()
    await wait(() => read('#emulator-connect'), 'external emulator selection')
    check(read('#emulator-version').textContent.trim() === '\u2014', 'Firmware must be unavailable until received')
    input('[aria-label="Emulator port"]', ${JSON.stringify(String(port))})
    await wait(() => read('[aria-label="Emulator port"]').value === ${JSON.stringify(String(port))}, 'port configuration')
    read('#emulator-connect').click()
    await wait(() => read('#emulator-status').textContent === 'Connected' && !read('#emulator-connect').disabled, 'TCP connection')
    read('[data-emulator-action="PING"]').click()
    await wait(() => read('#log').textContent.includes('PONG') && !read('[data-emulator-action="PING"]').disabled, 'Python PONG')
    read('[data-emulator-action="VERSION"]').click()
    await wait(() => read('#emulator-version').textContent === '1.0.0' && !read('[data-emulator-action="VERSION"]').disabled, 'Python firmware version')
    read('[data-emulator-action="INFO"]').click()
    await wait(() => read('#inspector').textContent.includes('EMU-001') && !read('[data-emulator-action="INFO"]').disabled, 'Python device information')
    input('[aria-label="Emulator command"]', ${JSON.stringify(`ECHO ${marker}`)})
    await wait(() => !read('[aria-label="Send command"]').disabled, 'terminal command enabled')
    read('[aria-label="Send command"]').click()
    await wait(() => [...read('#log').querySelectorAll('.received')].some(row => row.parentElement.textContent.includes(${JSON.stringify(`ECHO ${marker}`)})), 'unique Python response in terminal')
  `)
  await traceRequest(`ECHO ${marker}`, `ECHO ${marker}`)
  const connected = await run(`return window.portScope.externalEmulator.status()`)
  assert.equal(connected.version, '1.0.0')
  assert.equal(connected.info.id, 'EMU-001')
  assert.ok(connected.txBytes > 0 && connected.rxBytes > 0)
  phase = 'independent server shutdown and connection loss'
  assert.equal((await emulator.stop()).code, 0)
  await run(`
    await wait(() => /lost|error/i.test(read('#emulator-status').textContent), 'Python process exit detected')
    check(read('#emulator-version').textContent.trim() === '\u2014', 'Lost connection retained live firmware')
    check(read('[aria-label="Send command"]').disabled, 'Disconnected terminal can still send')
    const simulator = [...document.querySelectorAll('.explorer button.device')].find(row => row.textContent.includes('SIM-01'))
    simulator.click()
    await wait(() => read('#connect'), 'built-in simulator selection')
    check(read('#status').textContent === 'Connected', 'External loss interrupted the built-in simulator')
    const replies = [...read('#log').querySelectorAll('.received')].filter(row => row.parentElement.textContent.includes('PONG')).length
    read('[data-action="PING"]').click()
    await wait(() => [...read('#log').querySelectorAll('.received')].filter(row => row.parentElement.textContent.includes('PONG')).length > replies && !read('#connect').disabled, 'built-in PING after external loss')
  `)
  phase = 'server restart and UI reconnection'
  emulator = await startEmulator({ port })
  assert.notEqual(emulator.pid, firstPid)
  await run(`
    read('[data-device="external-emulator"]').click()
    await wait(() => read('#emulator-connect'), 'external selection after restart')
    read('#emulator-connect').click()
    await wait(() => read('#emulator-status').textContent === 'Connected' && !read('#emulator-connect').disabled, 'reconnection to new Python process')
    check(read('#emulator-version').textContent.trim() === '\u2014', 'Reconnect retained stale firmware')
    const replies = [...read('#log').querySelectorAll('.received')].filter(row => row.parentElement.textContent.includes('PONG')).length
    read('[data-emulator-action="PING"]').click()
    await wait(() => [...read('#log').querySelectorAll('.received')].filter(row => row.parentElement.textContent.includes('PONG')).length > replies && !read('[data-emulator-action="PING"]').disabled, 'reconnected PING completion')
  `)
  await traceRequest('PING', 'PONG')
  phase = 'read-only discovery regression'
  const discovery = await run(`
    let report = await window.portScope.getDeviceSnapshot()
    const deadline = Date.now() + 20000
    while (!report.completedAt && !report.error) {
      check(Date.now() < deadline, 'Automatic discovery did not complete')
      await new Promise(resolve => setTimeout(resolve, 100))
      report = await window.portScope.getDeviceSnapshot()
    }
    const initial = { providers: report.providers, usb: { status: report.usb?.status, message: report.usb?.message } }
    // Exercise the existing manual refresh path as well. Preserve evidence of a
    // failed startup scan; a second failed scan still fails this walkthrough.
    const previousCompletion = report.completedAt
    await wait(() => !read('#refresh').disabled, 'manual refresh available')
    read('#refresh').click()
    const refreshDeadline = Date.now() + 20000
    do {
      check(Date.now() < refreshDeadline, 'Manual discovery did not complete')
      await new Promise(resolve => setTimeout(resolve, 100))
      report = await window.portScope.getDeviceSnapshot()
    } while (report.completedAt === previousCompletion || read('#refresh').disabled)
    check(Boolean(report.completedAt) && !report.partial && !report.error, 'Real read-only discovery failed: ' + JSON.stringify(report.providers))
    check(report.usb?.status === 'ok' && !report.usb.stale, 'Real USB inventory failed: ' + JSON.stringify({ status: report.usb?.status, stale: report.usb?.stale, message: report.usb?.message }))
    check(new Set(report.ports.map(port => port.path.toUpperCase())).size === report.ports.length, 'Duplicate serial entries')
    check(new Set(report.usb.devices.map(device => device.deviceKey)).size === report.usb.devices.length, 'Duplicate USB parents')
    return { serialPorts: report.ports.length, usbDevices: report.usb.devices.length, providers: report.providers.map(provider => ({ source: provider.source, status: provider.status })), initial }
  `)
  phase = 'theme screenshots'
  // Windows may leave a harness-created window occluded. Visibility and actual
  // DOM state are the preconditions; requestAnimationFrame can suspend while
  // occluded and is not a reliable test-completion signal.
  win.show(); win.focus()
  console.log('Emulator smoke: theme capture', JSON.stringify({ elapsedMs: Date.now() - startedAt, visible: win.isVisible(), minimized: win.isMinimized() }))
  let previousScreenshot
  for (const theme of ['dark', 'light']) {
    await run(`
      if (document.documentElement.dataset.theme !== ${JSON.stringify(theme)}) read('[aria-label="Toggle theme"]').click()
      await wait(() => document.documentElement.dataset.theme === ${JSON.stringify(theme)}, 'Theme state')
    `)
    win.webContents.invalidate()
    let screenshot
    const frameDeadline = Date.now() + 5000
    do {
      await new Promise(resolve => setTimeout(resolve, 100))
      screenshot = (await win.webContents.capturePage()).toPNG()
    } while (previousScreenshot?.equals(screenshot) && Date.now() < frameDeadline)
    assert.ok(!previousScreenshot?.equals(screenshot), 'Theme changed in DOM but capture still contains the previous frame')
    fs.writeFileSync(path.join(output, `${theme}.png`), screenshot)
    previousScreenshot = screenshot
  }
  phase = 'resource cleanup'
  await run(`
    read('#emulator-connect').click()
    await wait(() => read('#emulator-status').textContent === 'Disconnected', 'external disconnect')
    const simulator = [...document.querySelectorAll('.explorer button.device')].find(row => row.textContent.includes('SIM-01'))
    simulator.click()
    await wait(() => read('#connect'), 'simulator selection for cleanup')
    read('[data-action="drop"]').click()
    await wait(() => read('#status').textContent === 'Connection lost' && !read('#connect').disabled, 'simulator loss')
    read('#connect').click()
    await wait(() => read('#status').textContent === 'Connected' && !read('#connect').disabled, 'simulator recovery')
    read('#connect').click()
    await wait(() => read('#status').textContent === 'Offline' && !read('#connect').disabled, 'simulator disconnect')
  `)
  assert.equal((await emulator.stop()).code, 0)
  const evidence = { firstPid, restartedPid: emulator.pid, port, marker, wireCounters: { tx: connected.txBytes, rx: connected.rxBytes }, discovery }
  fs.writeFileSync(path.join(output, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log('Emulator smoke passed:', JSON.stringify(evidence))
  clearTimeout(timeout)
  win.close()
  if (process.platform === 'darwin') app.quit()
}).catch(async error => {
  clearTimeout(timeout)
  console.error(`Emulator smoke failed during ${phase}:`, error)
  if (emulator) await emulator.stop().catch(cleanup => console.error('Emulator cleanup failed:', cleanup))
  app.exit(1)
})
