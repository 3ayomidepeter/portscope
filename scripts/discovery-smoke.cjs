// Read-only real-provider walkthrough. No signing, update-feed or installer work.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const output = path.join(root, 'out', 'discovery-smoke')
fs.mkdirSync(output, { recursive: true })
app.setPath('userData', fs.mkdtempSync(path.join(output, 'profile-')))
// Do not accidentally load a developer server or the user's existing profile.
delete process.env.ELECTRON_RENDERER_URL
const options = process.argv.slice(2)
for (const option of options) if (!/^--expect-ports=COM[1-9]\d*(,COM[1-9]\d*)*$/.test(option) && !/^--expect-usb=[\dA-Fa-f]{4}:[\dA-Fa-f]{4}:COM[1-9]\d*$/.test(option)) throw Error(`Unknown smoke option: ${option}`)
const expected = options.find(option => option.startsWith('--expect-ports='))?.split('=')[1].split(',') ?? []
const expectedUsb = options.find(option => option.startsWith('--expect-usb='))?.split('=')[1].toUpperCase().split(':')
let phase = 'startup'
const timeout = setTimeout(() => { console.error(`Discovery smoke timeout during ${phase}`); app.exit(1) }, 90000)
require('../out/main/index.js')

app.whenReady().then(async () => {
  const win = BrowserWindow.getAllWindows()[0]
  assert.ok(win, 'Application window missing')
  const preferences = win.webContents.getLastWebPreferences()
  assert.equal(preferences.sandbox, true)
  assert.equal(preferences.contextIsolation, true)
  assert.equal(preferences.nodeIntegration, false)
  if (process.platform === 'win32') assert.equal(win.isWindowMessageHooked(0x0219), true, 'Native WM_DEVICECHANGE hook missing')
  if (win.webContents.isLoadingMainFrame()) await new Promise((resolve, reject) => {
    win.webContents.once('did-finish-load', resolve)
    win.webContents.once('did-fail-load', (_event, code, message) => reject(Error(`Renderer load failed: ${code} ${message}`)))
  })
  phase = 'discovery and simulator walkthrough'
  const evidence = await win.webContents.executeJavaScript(`(async () => {
    const check = (value, message) => { if (!value) throw Error(message) }
    const wait = async (condition, message, timeout = 20000) => {
      const deadline = Date.now() + timeout
      while (!condition()) {
        if (Date.now() >= deadline) throw Error('Timed out: ' + message)
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    const read = selector => document.querySelector(selector)
    await wait(() => read('#connect') && window.portScope?.discoverPorts, 'React and preload')
    check(typeof window.portScope.getDeviceSnapshot === 'function', 'Cached device snapshot bridge missing')
    check(typeof window.portScope.onDevicesChanged === 'function', 'Device notification bridge missing')
    const waitSnapshot = async (condition, message) => {
      const deadline = Date.now() + 20000
      do {
        const snapshot = await window.portScope.getDeviceSnapshot()
        if (condition(snapshot)) return snapshot
        if (Date.now() >= deadline) throw Error('Timed out: ' + message)
        await new Promise(resolve => setTimeout(resolve, 100))
      } while (true)
    }
    check(location.protocol === 'file:', 'Renderer must load from the local build')
    check(document.visibilityState === 'visible', 'Application window must be visible')
    check(typeof window.require === 'undefined', 'Renderer must not have Node access')
    // This read-only bridge returns cached state. Startup must discover devices
    // without a Refresh click, ports:discover invocation or synthetic hardware.
    const initial = await waitSnapshot(snapshot => Boolean(snapshot.completedAt), 'automatic startup discovery')
    check(!initial.partial && !initial.error, 'Automatic startup discovery failed: ' + JSON.stringify(initial.providers))
    check(initial.usb?.status === 'ok' && !initial.usb.stale, 'Automatic startup USB inventory failed: ' + JSON.stringify(initial.usb))
    check(initial.monitoring === ${JSON.stringify(process.platform === 'win32' ? 'native' : 'polling')}, 'Unexpected monitoring mode')
    await wait(() => !read('#refresh').disabled && !read('.last-refresh').textContent.includes('Never'), 'initial discovery rendered')
    let changes = 0
    const unsubscribe = window.portScope.onDevicesChanged(() => { changes++ })
    check(typeof unsubscribe === 'function', 'Device listener cleanup missing')
    read('#connect').click()
    await wait(() => read('#status').textContent === 'Connected' && !read('#connect').disabled, 'simulator connect')
    read('[data-action="VERSION"]').click()
    await wait(() => read('#version').textContent === '1.4.2' && !read('#connect').disabled, 'simulator VERSION')
    read('#refresh').click()
    const report = await waitSnapshot(snapshot => snapshot.completedAt !== initial.completedAt, 'manual discovery completion')
    await wait(() => !read('#refresh').disabled, 'manual discovery')
    unsubscribe()
    check(report.revision === initial.revision, 'Unchanged manual discovery changed the snapshot revision: ' + JSON.stringify({ initial, report }))
    check(JSON.stringify(report.events) === JSON.stringify(initial.events), 'Unchanged manual discovery duplicated hardware events')
    check(changes === 0, 'Unchanged manual discovery sent duplicate notifications')
    check(!report.partial, 'Real discovery provider failed: ' + JSON.stringify(report.providers))
    check(report.providers.every(provider => provider.status === 'ok'), 'Incomplete provider result')
    check(report.usb && report.usb.status === 'ok' && !report.usb.stale, 'USB inventory failed or incomplete: ' + JSON.stringify(report.usb))
    check(read('#status').textContent === 'Connected', 'Discovery interrupted simulator')
    const rows = [...document.querySelectorAll('.explorer button[data-port-path]')]
    const paths = rows.map(row => row.dataset.portPath)
    check(new Set(paths.map(value => ${process.platform === 'win32'} ? value.toUpperCase() : value)).size === paths.length, 'Duplicate physical device rows')
    check(JSON.stringify(paths) === JSON.stringify(report.ports.map(port => port.path)), 'UI devices differ from the main-process snapshot')
    const expected = ${JSON.stringify(expected)}
    for (const port of expected) check(paths.includes(port), 'Expected real device absent: ' + port)
    const categories = { serial: 'Serial device', 'usb-modem': 'USB modem', management: 'Management interface', unknown: 'Unknown device' }
    const sources = { serialport: 'SerialPort', 'win32-serialport': 'CIM serial', 'win32-potsmodem': 'CIM modem' }
    for (const port of report.ports) {
      rows.find(row => row.dataset.portPath === port.path).click()
      await wait(() => read('#inspector .device-title h2').textContent === (port.friendlyName || port.path), 'inspector selection')
      const details = Object.fromEntries([...document.querySelectorAll('.details > div')].map(row => [row.querySelector('span').textContent, row.querySelector('strong').textContent]))
      check(details['Connection status'] === 'Not connected', 'Discovery incorrectly claims a connection')
      check(details['Port path'] === port.path && details['Device category'] === categories[port.category], 'Incorrect physical classification')
      check(details['Discovery source'] === port.sources.map(source => sources[source]).join(', '), 'Missing discovery sources')
      if (port.status) check(details['OS device status'] === port.status, 'Missing OS status')
      for (const [key, label] of [['manufacturer', 'Manufacturer'], ['vendorId', 'Vendor ID'], ['productId', 'Product ID']]) {
        if (port[key]) check(details[label] === port[key], 'Missing hardware metadata: ' + label)
      }
      check(!read('#connect'), 'Physical device exposed a connect action')
    }
    const usbRows = [...document.querySelectorAll('.explorer button[data-usb-key]')]
    check(usbRows.length === report.usb.devices.length, 'USB interface records were counted as extra physical devices')
    check(new Set(usbRows.map(row => row.dataset.usbKey)).size === usbRows.length, 'Duplicate USB parent rows')
    const expectedUsb = ${JSON.stringify(expectedUsb ?? null)}
    if (expectedUsb) check(report.usb.devices.some(device => device.vendorId === expectedUsb[0] && device.productId === expectedUsb[1] && device.serialPorts.includes(expectedUsb[2])), 'Expected USB parent/serial relationship missing')
    const hex = value => '0x' + value.toString(16).padStart(2, '0').toUpperCase()
    for (const device of report.usb.devices) {
      usbRows.find(row => row.dataset.usbKey === device.deviceKey).click()
      await wait(() => read('[aria-label="USB device inspector"] .device-title h2')?.textContent === (device.name || ({ composite: 'Composite USB device', hub: 'USB hub', device: 'USB device' })[device.classification]), 'USB selection')
      const inspector = read('[aria-label="USB device inspector"]')
      check(!read('#connect'), 'USB device exposed a connect action')
      const tab = async name => {
        [...inspector.querySelectorAll('[role="tab"]')].find(button => button.textContent === name).click()
        await wait(() => [...inspector.querySelectorAll('[role="tab"]')].some(button => button.textContent === name && button.getAttribute('aria-selected') === 'true'), 'USB tab ' + name)
        return inspector.querySelector('[role="tabpanel"]:not([hidden])')
      }
      const descriptors = await tab('Descriptors')
      const fields = Object.fromEntries([...descriptors.querySelectorAll('dl > div')].map(row => [row.querySelector('dt').textContent, row.querySelector('dd').textContent]))
      for (const [key, label] of [['vendorId', 'Vendor ID'], ['productId', 'Product ID'], ['revision', 'Revision'], ['busNumber', 'Bus number'], ['deviceAddress', 'Device address']]) check(fields[label] === (device[key] === undefined ? 'Not reported' : String(device[key])), 'USB descriptor differs from OS evidence: ' + label)
      for (const [key, label] of [['deviceClass', 'Device class'], ['deviceSubclass', 'Device subclass'], ['deviceProtocol', 'Device protocol']]) check(fields[label] === (device[key] === undefined ? 'Not reported' : hex(device[key])), 'USB class differs from OS evidence: ' + label)
      const interfaces = await tab('Interfaces')
      check(interfaces.querySelectorAll('.usb-interface').length === device.interfaces.length, 'USB function rows differ from inventory')
      const associated = await tab('Serial ports')
      for (const path of device.serialPorts) check(associated.textContent.includes(path), 'USB serial relationship missing in inspector')
      const drivers = await tab('Drivers')
      if (device.driver?.name) check(drivers.textContent.includes(device.driver.name), 'USB driver missing')
      await tab('Overview')
    }
    const simulator = [...document.querySelectorAll('.explorer button.device')].find(row => row.textContent.includes('SIM-01'))
    simulator.click()
    await wait(() => read('#connect'), 'simulator selection')
    check(read('#status').textContent === 'Connected', 'Physical selection changed simulator state')
    read('[data-action="PING"]').click()
    await wait(() => read('#log').textContent.includes('PONG') && !read('#connect').disabled, 'simulator PING')
    return report
  })()`)
  console.log('Discovery provider evidence:', JSON.stringify(evidence))
  phase = 'automatic scheduled discovery while simulator is connected'
  console.log('Discovery smoke: waiting for one scheduled discovery using cached snapshots only; no manual refresh.')
  const automatic = await win.webContents.executeJavaScript(`(async () => {
    const baseline = ${JSON.stringify(evidence)}
    let notifications = 0
    const unsubscribe = window.portScope.onDevicesChanged(() => { notifications++ })
    try {
      const deadline = Date.now() + 45000
      do {
        const current = await window.portScope.getDeviceSnapshot()
        if (document.querySelector('#status').textContent !== 'Connected') throw Error('Automatic discovery interrupted simulator')
        if (current.completedAt !== baseline.completedAt) {
          if (current.partial || current.error) throw Error('Scheduled discovery failed: ' + JSON.stringify(current.providers))
          if (current.revision !== baseline.revision || JSON.stringify(current.events) !== JSON.stringify(baseline.events)) throw Error('Unchanged scheduled discovery duplicated hardware events or changed revision')
          if (notifications !== 0) throw Error('Unchanged scheduled discovery sent duplicate notifications')
          return { completedAt: current.completedAt, revision: current.revision, events: current.events.length, notifications }
        }
        if (Date.now() >= deadline) throw Error('Scheduled discovery did not complete without manual refresh')
        await new Promise(resolve => setTimeout(resolve, 250))
      } while (true)
    } finally { unsubscribe() }
  })()`)
  console.log('Automatic monitoring evidence:', JSON.stringify(automatic))
  phase = 'simulator recovery'
  await win.webContents.executeJavaScript(`(async () => {
    const check = (value, message) => { if (!value) throw Error(message) }
    const wait = async (condition, message) => {
      const deadline = Date.now() + 20000
      while (!condition()) {
        if (Date.now() >= deadline) throw Error('Timed out: ' + message)
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    const read = selector => document.querySelector(selector)
    read('[data-action="drop"]').click()
    await wait(() => read('#status').textContent === 'Connection lost' && !read('#connect').disabled, 'simulator loss')
    read('#connect').click()
    await wait(() => read('#status').textContent === 'Connected' && !read('#connect').disabled, 'simulator recovery')
    check(['—', ''].includes(read('#version').textContent), 'Reconnect retained stale firmware')
    read('#connect').click()
    await wait(() => read('#status').textContent === 'Offline' && !read('#connect').disabled, 'simulator disconnect')
    read('#clear').click()
    await wait(() => !read('#log').textContent.includes('PONG'), 'clear simulator log')
    const rows = [...document.querySelectorAll('.explorer button[data-usb-key]')]
    const target = ${JSON.stringify(expectedUsb ? evidence.usb.devices.find(device => device.vendorId === expectedUsb[0] && device.productId === expectedUsb[1] && device.serialPorts.includes(expectedUsb[2]))?.deviceKey : undefined)}
    const selected = rows.find(row => row.dataset.usbKey === target) || rows[0]
    if (selected) {
      selected.click()
      await wait(() => read('[aria-label="USB device inspector"]'), 'USB screenshot selection')
      ;[...document.querySelectorAll('[role="tab"]')].find(button => button.textContent === 'Descriptors').click()
    }
  })()`)
  phase = 'theme screenshots'
  let previousScreenshot
  for (const theme of ['dark', 'light']) {
    await win.webContents.executeJavaScript(`(async () => {
      if (document.documentElement.dataset.theme !== ${JSON.stringify(theme)}) document.querySelector('[aria-label="Toggle theme"]').click()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      if (document.documentElement.dataset.theme !== ${JSON.stringify(theme)}) throw Error('Theme toggle failed')
    })()`)
    win.webContents.invalidate()
    let screenshot
    const frameDeadline = Date.now() + 5000
    do {
      await new Promise(resolve => setTimeout(resolve, 100))
      screenshot = (await win.webContents.capturePage()).toPNG()
    } while (previousScreenshot?.equals(screenshot) && Date.now() < frameDeadline)
    assert.ok(!previousScreenshot?.equals(screenshot), 'Theme changed in DOM but the screenshot still contains the previous frame')
    fs.writeFileSync(path.join(output, `${theme}.png`), screenshot)
    previousScreenshot = screenshot
  }
  console.log('Discovery smoke passed: automatic startup, scheduled serial/USB discovery, native notification hook, no duplicate events, unique USB parents, descriptor/interface/driver tabs, serial correlations, both themes, simulator recovery; physical ports and USB interfaces remain unopened.')
  clearTimeout(timeout)
  phase = 'normal window close'
  win.close()
  if (process.platform === 'darwin') app.quit()
}).catch(error => {
  console.error(`Discovery smoke failed during ${phase}:`, error)
  clearTimeout(timeout)
  app.exit(1)
})
