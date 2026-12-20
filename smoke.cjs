const { app, BrowserWindow, dialog } = require('electron')
const startedAt = Date.now()
let lastPhase = 'loading main-process bundle', phaseStartedAt = startedAt, progressMessages = 0
const rendererDiagnostics = []
const progress = phase => {
  lastPhase = String(phase).slice(0, 160)
  phaseStartedAt = Date.now()
  // Fixed walkthrough labels only; never print serial metadata or payloads here.
  if (progressMessages++ < 80) console.log(`[smoke +${((phaseStartedAt - startedAt) / 1000).toFixed(3)}s] ${lastPhase}`)
}
const diagnose = (event, details = {}) => {
  const record = { event, elapsedMs: Date.now() - startedAt, ...details }
  rendererDiagnostics.push(record)
  if (rendererDiagnostics.length > 8) rendererDiagnostics.shift()
  console.error('[smoke renderer]', JSON.stringify(record))
}
const failureContext = () => ({ lastPhase, elapsedMs: Date.now() - startedAt, phaseElapsedMs: Date.now() - phaseStartedAt, rendererDiagnostics })
app.on('browser-window-created', (_event, window) => {
  progress('application window created')
  window.once('unresponsive', () => diagnose('unresponsive'))
  window.once('responsive', () => diagnose('responsive'))
  window.webContents.once('dom-ready', () => progress('renderer DOM ready'))
  window.webContents.once('did-finish-load', () => progress('renderer page loaded'))
  window.webContents.once('did-fail-load', (_event, code, description, _url, mainFrame) => diagnose('did-fail-load', { code, description: String(description).slice(0, 160), mainFrame }))
  window.webContents.once('render-process-gone', (_event, details) => diagnose('render-process-gone', { reason: details.reason, exitCode: details.exitCode }))
  window.webContents.on('console-message', details => {
    const prefix = 'PORTSCOPE_SMOKE_PHASE:'
    if (typeof details.message === 'string' && details.message.startsWith(prefix)) progress(details.message.slice(prefix.length))
  })
})
progress(lastPhase)
const originalShowMessageBox = dialog.showMessageBox
let updateConfirmations = 0
// Test-only native dialog response. Production confirmation logic remains intact.
dialog.showMessageBox = async (...args) => {
  const options = args[args.length - 1]
  if (options.title !== 'PortScope update' || options.message !== 'Confirm simulated restart? The application will remain open.' || options.defaultId !== 0 || options.cancelId !== 0) throw Error('Unexpected native confirmation in smoke walkthrough')
  updateConfirmations++
  return { response: 1, checkboxChecked: false }
}
require('./out/main/index.js')

const timeout = setTimeout(() => {
  console.error('Smoke check failed: startup or walkthrough timed out', JSON.stringify(failureContext()))
  app.exit(1)
}, 120000)

app.whenReady().then(async () => {
  try {
    progress('Electron ready; locating application window')
    const window = BrowserWindow.getAllWindows()[0]
    if (!window) throw new Error('Application window was not created')
    if (window.webContents.isLoadingMainFrame()) {
      progress('waiting for renderer page load')
      await new Promise((resolve, reject) => {
        window.webContents.once('did-finish-load', resolve)
        window.webContents.once('did-fail-load', (_event, code, description) => reject(new Error(`Window failed to load: ${code} ${description}`)))
      })
    }
    progress('starting renderer walkthrough')
    const discoveryResult = await window.webContents.executeJavaScript(`(async () => {
      const phase = message => console.info('PORTSCOPE_SMOKE_PHASE:' + message)
      const check = (condition, message) => { if (!condition) throw new Error(message) }
      const element = selector => {
        const result = document.querySelector(selector)
        check(result, 'Missing control: ' + selector)
        return result
      }
      const waitFor = async (condition, message) => {
        phase('waiting: ' + message)
        const deadline = Date.now() + 15000
        while (!condition()) {
          if (Date.now() >= deadline) throw new Error('Timed out: ' + message)
          await new Promise(resolve => setTimeout(resolve, 20))
        }
      }
      const status = () => element('#status').textContent
      const version = () => element('#version').textContent
      const log = () => element('#log').textContent
      const connect = () => element('#connect')
      const commands = () => ['VERSION', 'PING', 'drop'].map(action => element('[data-action="' + action + '"]'))
      const controls = online => {
        check(!connect().disabled, 'Connect/disconnect should be enabled')
        commands().forEach(button => check(button.disabled !== online, button.textContent + ' has incorrect disabled state'))
      }
      const clickAndWait = async (button, condition, message) => {
        check(!button.disabled, message + ': button is disabled')
        button.click()
        await waitFor(condition, message)
      }
      phase('initial simulator and preload checks')
      check(window.portScope && typeof window.portScope.send === 'function' && typeof window.portScope.listPorts === 'function', 'Electron bridge is missing')
      check(element('#mode').textContent === 'Electron · Simulator', 'Browser fallback is active or simulator mode is missing')
      check(status() === 'Offline' && (version() === '—' || version() === ''), 'Initial state must be offline with no firmware')
      check(connect().textContent === 'Connect', 'Initial action must be Connect')
      controls(false)
      const settings = element('.simulation-settings')
      settings.querySelector('summary').click()
      const boxes = settings.querySelectorAll('input[type="checkbox"]')
      check(boxes.length === 5, 'Simulation controls missing')
      boxes[4].click()
      settings.querySelector('button').click()
      await waitFor(() => log().includes('Simulator settings saved'), 'apply connection failure setting')
      await clickAndWait(connect(), () => status() === 'Connection lost' && !connect().disabled, 'simulated connection failure')
      check(/Simulated connection failure/i.test(log()), 'Connection failure did not reach the interface')
      boxes[4].click(); boxes[0].click()
      element('#clear').click()
      await waitFor(() => !log().includes('Simulator settings saved'), 'clear prior settings log')
      settings.querySelector('button').click()
      await waitFor(() => log().includes('Simulator settings saved'), 'apply fragmented response setting')
      await clickAndWait(connect(), () => status() === 'Connected' && !connect().disabled, 'connect')
      check(connect().textContent === 'Disconnect', 'Connected action must be Disconnect')
      controls(true)
      await clickAndWait(commands()[0], () => version() === '1.4.2' && !connect().disabled, 'read firmware')
      const refresh = element('#refresh')
      refresh.click()
      await new Promise(resolve => setTimeout(resolve, 20))
      await waitFor(() => !refresh.disabled && /serial ports? found|Discovery failed/.test(element('#discovery-status').textContent), 'physical discovery')
      check(/serial ports? found|Discovery failed/.test(element('#discovery-status').textContent), 'Discovery did not report a result or retryable error')
      check(status() === 'Connected' && version() === '1.4.2', 'Discovery changed the simulator session')
      await clickAndWait(commands()[1], () => log().includes('PING → PONG') && !!element('#log time') && !connect().disabled, 'timestamped PONG')
      const terminal = element('[aria-label="Simulator command"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(terminal, 'STATUS')
      terminal.dispatchEvent(new Event('input', { bubbles: true }))
      element('.terminal-input button:last-child').click()
      await waitFor(() => log().includes('SIM-01 Connected'), 'interactive simulator terminal')
      await clickAndWait(commands()[2], () => status() === 'Connection lost' && !connect().disabled, 'simulate unplug')
      check(version() === '—' || version() === '', 'Firmware remains stale after unplug')
      check(connect().textContent === 'Reconnect', 'Lost connection must offer Reconnect')
      controls(false)
      await clickAndWait(connect(), () => status() === 'Connected' && !connect().disabled, 'reconnect')
      check(version() === '—' || version() === '', 'Reconnect must not restore stale firmware')
      controls(true)
      const previousPongs = (log().match(/PONG/g) || []).length
      await clickAndWait(commands()[1], () => (log().match(/PONG/g) || []).length > previousPongs && !connect().disabled, 'ping after reconnect')
      check((log().match(/PONG/g) || []).length === previousPongs + 1, 'One ping must produce exactly one response')
      await clickAndWait(commands()[0], () => version() === '1.4.2' && !connect().disabled, 'read firmware after reconnect')
      element('#clear').click()
      await waitFor(() => !log().includes('PONG'), 'clear log')
      check(status() === 'Connected' && version() === '1.4.2', 'Clear log changed the session')
      controls(true)
      await clickAndWait(connect(), () => status() === 'Offline' && !connect().disabled, 'disconnect')
      check(version() === '—' || version() === '', 'Disconnect did not clear firmware')
      check(connect().textContent === 'Connect', 'Offline action must be Connect')
      controls(false)
      element('[aria-label="Settings"]').click()
      await waitFor(() => document.querySelector('[aria-label="Application updates"]'), 'update settings')
      await waitFor(() => element('[aria-label="Application updates"]').textContent.includes('Simulation'), 'simulated update service')
      const updatePanel = element('[aria-label="Application updates"]')
      const updateButton = text => [...updatePanel.querySelectorAll('button')].find(button => button.textContent === text)
      await clickAndWait(updateButton('Check for updates'), () => updatePanel.textContent.includes('Simulated update available'), 'check simulated update')
      await clickAndWait(updateButton('Download update'), () => updatePanel.textContent.includes('Simulated update ready'), 'download simulated update')
      const updates = window.portScope.updates
      phase('update installation blocked by active device session')
      await window.portScope.send('connect')
      check(!(await updates.status()).canInstall, 'An active device session must prevent update installation')
      await waitFor(() => updateButton('Restart and install').disabled, 'restart control disabled during active session')
      let refusedWhileConnected = false
      try { await updates.install(true) } catch (error) { refusedWhileConnected = /Installation is disabled|Disconnect the active device session/.test(error.message) }
      check(refusedWhileConnected, 'Main process accepted installation during an active device session')
      check((await updates.status()).state === 'ready', 'Refused installation changed the downloaded update')
      phase('disconnecting device before simulated update confirmation')
      await window.portScope.send('disconnect')
      await waitFor(() => !updateButton('Restart and install').disabled, 'restart enabled after disconnect')
      await clickAndWait(updateButton('Restart and install'), () => updatePanel.textContent.includes('Simulated restart confirmed'), 'native main-process simulated restart confirmation')
      check((await updates.status()).state === 'idle', 'Simulated restart did not return to idle')
      phase('simulated download cancellation and pending request cleanup')
      await updates.check('available')
      const downloading = updates.download()
      await new Promise(resolve => setTimeout(resolve, 50))
      const cancelled = await updates.cancelDownload()
      const cancelledCompletion = await downloading
      check(cancelled.state === 'available' && cancelled.errorCode === 'cancelled', 'Simulated download cancellation did not report a retryable result')
      check(cancelledCompletion.state === 'available' && cancelledCompletion.errorCode === 'cancelled', 'Cancelled request did not finish consistently')
      await waitFor(() => updatePanel.textContent.includes('Simulated download cancelled'), 'cancelled download visible in settings')
      check((await updates.status()).progress === 0, 'Cancelled download was automatically resumed')
      phase('explicit simulated download recovery')
      await updates.check('available')
      await waitFor(() => !updateButton('Download update').disabled && updatePanel.textContent.includes('Simulated update available'), 'explicit update check after cancellation')
      await clickAndWait(updateButton('Download update'), () => updatePanel.textContent.includes('Simulated update ready'), 'explicit download recovery after cancellation')
      phase('renderer walkthrough assertions complete')
      return element('#discovery-status').textContent
    })()`)
    if (updateConfirmations !== 1) throw Error(`Expected one simulated native restart confirmation, received ${updateConfirmations}`)
    console.log('Electron simulator walkthrough passed')
    console.log('Electron update walkthrough: active-session guard, native simulated confirmation, cancellation and explicit recovery passed')
    console.log('Electron discovery:', discoveryResult)
    clearTimeout(timeout)
    dialog.showMessageBox = originalShowMessageBox
    app.exit(0)
  } catch (error) {
    console.error('Smoke check failed:', error, JSON.stringify(failureContext()))
    clearTimeout(timeout)
    dialog.showMessageBox = originalShowMessageBox
    app.exit(1)
  }
}).catch(error => {
  console.error('Smoke check failed during startup:', error, JSON.stringify(failureContext()))
  clearTimeout(timeout)
  dialog.showMessageBox = originalShowMessageBox
  app.exit(1)
})
