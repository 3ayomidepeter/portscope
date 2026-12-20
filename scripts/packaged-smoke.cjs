const { spawn } = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const { createCdpClient } = require('./packaged-smoke-cdp.cjs')

const root = path.join(__dirname, '..')
const arguments_ = process.argv.slice(2)
let portable = false, overrideExecutable, overrideVersion
for (let index = 0; index < arguments_.length; index++) {
  const argument = arguments_[index]
  if (argument === '--portable') portable = true
  else if (argument === '--executable' || argument === '--version') {
    const value = arguments_[++index]
    if (!value || value.startsWith('--')) throw Error(`Missing value for ${argument}`)
    if (argument === '--executable') overrideExecutable = value
    else overrideVersion = value
  } else throw Error(`Unknown packaged smoke argument: ${argument}`)
}
if (portable && overrideExecutable) throw Error('Choose either the portable package or an isolated executable')
if (Boolean(overrideExecutable) !== Boolean(overrideVersion)) throw Error('An isolated executable requires both --executable and --version')
const expectedVersion = overrideVersion || require('../package.json').version
if (!/^\d+\.\d+\.\d+$/.test(expectedVersion)) throw Error('Invalid expected application version')
const executable = overrideExecutable ? path.resolve(overrideExecutable) : portable ? path.join(root, 'release', `PortScope-${expectedVersion}-win-x64-portable.exe`) : path.join(root, 'release', 'win-unpacked', 'PortScope.exe')
if (!fs.existsSync(executable)) throw Error('The requested packaged executable is missing; build it first')
if (overrideExecutable) {
  const releaseRoot = fs.realpathSync(path.join(root, 'release'))
  const actual = fs.realpathSync(executable), relative = path.relative(releaseRoot, actual)
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`) || !fs.lstatSync(executable).isFile() || path.basename(actual) !== 'PortScope.exe') throw Error('Isolated smoke executable must be a regular PortScope.exe inside this project release directory')
}
const profile = fs.mkdtempSync(path.join(root, 'release', 'smoke-profile-'))
function verifyUpdatePreferenceFile() {
  const file = path.join(profile, 'update-preference.json')
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) throw Error('Automatic update preference was not written inside the isolated profile')
  const preference = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!preference || typeof preference !== 'object' || Array.isArray(preference) || preference.automaticChecks !== true) throw Error('Invalid persisted automatic update preference')
  if (fs.existsSync(`${file}.tmp`)) throw Error('Automatic update preference write did not finish atomically')
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) })
})
async function run(restart) {
  const started = Date.now(), runName = restart ? 'restart' : 'initial'
  const port = await freePort(), env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  // Packaged apps must ignore development renderer overrides.
  env.ELECTRON_RENDERER_URL = 'http://127.0.0.1:9/'
  // This is the GUI under test, not a console helper. On Windows SW_HIDE also
  // hides its first native window, causing background-throttled UI execution.
  const child = spawn(executable, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], { env, cwd: path.dirname(executable), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false })
  let exited = false, exitCode, exitSignal, launchError, diagnostics = '', ws, phase = 'launching'
  const lifecycle = []
  let diagnosticLines = 0
  const record = (event, details = {}, print = true) => {
    const entry = { event, run: runName, phase, pid: child.pid, elapsedMs: Date.now() - started, ...details }
    if (typeof entry.error === 'string') entry.error = entry.error.slice(0, 500)
    lifecycle.push(entry)
    if (lifecycle.length > 40) lifecycle.shift()
    if (print && diagnosticLines++ < 80) console.log('[packaged smoke]', JSON.stringify(entry))
  }
  const setPhase = next => { phase = next; record('phase') }
  record('spawn-requested', { executable, port })
  const retainDiagnostics = chunk => { diagnostics = (diagnostics + chunk.toString()).slice(-8000) }
  child.stdout.on('data', retainDiagnostics)
  child.stderr.on('data', retainDiagnostics)
  child.once('error', error => { launchError = error; exited = true; record('process-error', { error: error.message, code: error.code }) })
  child.once('exit', (code, signal) => { exited = true; exitCode = code; exitSignal = signal; record('process-exit', { code, signal }) })
  child.once('close', (code, signal) => record('process-streams-closed', { code, signal }))
  // The portable launcher must extract the app before Electron can start.
  const deadline = Date.now() + (portable ? 240000 : 60000)
  try {
    let page
    while (Date.now() < deadline && !page) {
      if (launchError) throw Error(`Could not launch packaged application: ${launchError.message}`)
      if (exited) throw Error(`Packaged app exited during startup (${exitCode})`)
      try { const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json(); page = list.find(item => item.type === 'page' && item.url.startsWith('file:')) } catch {}
      if (!page) await sleep(200)
    }
    if (!page) throw Error('Packaged renderer did not become available')
    setPhase('connecting-cdp')
    ws = new WebSocket(page.webSocketDebuggerUrl)
    ws.addEventListener('close', event => record('cdp-closed', { code: event.code, clean: event.wasClean, reason: String(event.reason || '').slice(0, 160) }))
    ws.addEventListener('error', event => record('cdp-error', { error: event.message || event.error?.message || 'socket error' }))
    await new Promise((resolve, reject) => {
      const cleanup = () => { ws.removeEventListener('open', opened); ws.removeEventListener('close', closed); ws.removeEventListener('error', failed) }
      const opened = () => { cleanup(); record('cdp-opened'); resolve() }
      const closed = event => { cleanup(); reject(Error(`CDP closed before opening (code ${event.code})`)) }
      const failed = event => { cleanup(); reject(Error(`CDP could not open: ${event.message || event.error?.message || 'socket error'}`)) }
      ws.addEventListener('open', opened); ws.addEventListener('close', closed); ws.addEventListener('error', failed)
    })
    const call = createCdpClient(ws, { onEvent: (event, details) => record(event, details, event === 'cdp-call-failed') })
    setPhase('waiting-for-renderer')
    let ready = false, rendererState
    const loadDeadline = Date.now() + 60000
    while (!ready && Date.now() < loadDeadline) {
      // #root exists in static HTML before React mounts. Wait for functional
      // controls and the sandboxed bridge within the same existing load budget.
      try {
        const state = await call('Runtime.evaluate', { expression: "({ loaded: document.readyState === 'complete' && location.protocol === 'file:' && !!document.querySelector('#connect') && !!document.querySelector('[aria-label=\"Settings\"]') && typeof window.portScope?.updates?.status === 'function', visibility: document.visibilityState })", returnByValue: true })
        rendererState = state.result?.value
        ready = rendererState?.loaded === true && rendererState?.visibility === 'visible'
      } catch {}
      if (!ready) await sleep(100)
    }
    if (!ready) throw Error(`Packaged renderer did not become loaded and visible: ${JSON.stringify(rendererState)}`)
    record('renderer-visible', rendererState)
    const evaluate = async (name, expression) => {
      setPhase(name)
      const evaluationStarted = Date.now()
      try {
        const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
        if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
        record('evaluation-passed', { durationMs: Date.now() - evaluationStarted })
        return result.result.value
      } catch (error) { throw Error(`${name}: ${error.message}`, { cause: error }) }
    }
    // Each logical section owns its existing 30-second CDP request limit. The
    // former single request combined every independent 15-second UI wait.
    const bootstrap = `
      const get = selector => { const e = document.querySelector(selector); if (!e) throw Error('Missing ' + selector); return e }
      const wait = async (fn, what) => { const end = Date.now() + 15000; while (!await fn()) { if (Date.now() > end) throw Error('Timed out: ' + what); await new Promise(r => setTimeout(r, 25)) } }
    `
    let discovery
    if (restart) {
      await evaluate('checking-persisted-theme-and-sidebar', `(async () => {
      const end = Date.now() + 15000
      while ((!document.querySelector('[aria-label="Expand navigation"]') || document.documentElement.dataset.theme !== 'light') && Date.now() < end) await new Promise(r => setTimeout(r, 25))
      if (document.documentElement.dataset.theme !== 'light') throw Error('Theme preference did not persist')
      if (!document.querySelector('[aria-label="Expand navigation"]')) throw Error('Sidebar preference did not persist')
      return 'Theme and sidebar preferences persisted'
    })()`)
      await evaluate('checking-persisted-update-preference', `(async () => {
      if (!window.portScope?.updates) throw Error('Update preload bridge missing after restart')
      // Startup may check the fixed official feed. Its network outcome is unrelated
      // to persistence, and must never unlock downloads or installation.
      const updateStatus = await window.portScope.updates.status()
      if (updateStatus.automaticChecks !== true) throw Error('Automatic update check preference did not persist across restart')
      if (updateStatus.simulated || updateStatus.canDownload || updateStatus.canInstall) throw Error('Restart changed production update restrictions')
      return 'Automatic update check preference and restrictions persisted'
    })()`)
    } else {
      discovery = await evaluate('checking-simulator-and-discovery', `(async () => {
      ${bootstrap}
      await wait(() => document.querySelector('#connect'), 'renderer')
      if (!window.portScope || typeof window.portScope.listPorts !== 'function') throw Error('Preload bridge missing')
      if (get('#mode').textContent !== 'Electron · Simulator') throw Error('Desktop simulator mode missing')
      await wait(() => /serial ports? found|Discovery failed/.test(get('#discovery-status').textContent), 'discovery')
      if (/Discovery failed/.test(get('#discovery-status').textContent)) throw Error('Packaged native discovery failed')
      const discovery = get('#discovery-status').textContent
      const settings = get('.simulation-settings'); settings.querySelector('summary').click()
      const flags = settings.querySelectorAll('input[type="checkbox"]'); if (flags.length !== 5) throw Error('Simulation controls missing')
      flags[4].click(); settings.querySelector('button').click()
      await wait(() => get('#log').textContent.includes('Simulator settings saved'), 'simulation settings')
      get('#connect').click(); await wait(() => get('#status').textContent === 'Connection lost' && !get('#connect').disabled, 'simulated failure')
      flags[4].click(); flags[0].click(); get('#clear').click()
      await wait(() => !get('#log').textContent.includes('Simulator settings saved'), 'clear log')
      settings.querySelector('button').click(); await wait(() => get('#log').textContent.includes('Simulator settings saved'), 'fragment settings')
      get('#connect').click(); await wait(() => get('#status').textContent === 'Connected' && !get('#connect').disabled, 'connect')
      get('[data-action="VERSION"]').click(); await wait(() => get('#version').textContent === '1.4.2' && !get('#connect').disabled, 'version')
      get('[data-action="PING"]').click(); await wait(() => get('#log').textContent.includes('PING → PONG') && !get('#connect').disabled, 'ping')
      get('[data-action="drop"]').click(); await wait(() => get('#status').textContent === 'Connection lost' && !get('#connect').disabled, 'drop')
      if (get('#version').textContent !== '—') throw Error('Firmware not cleared on loss')
      get('#connect').click(); await wait(() => get('#status').textContent === 'Connected' && !get('#connect').disabled, 'reconnect')
      if (get('#version').textContent !== '—') throw Error('Stale firmware after reconnect')
      get('#connect').click(); await wait(() => get('#status').textContent === 'Offline' && !get('#connect').disabled, 'disconnect')
      return discovery
    })()`)
      await evaluate('checking-production-update-ipc-and-controls', `(async () => {
      ${bootstrap}
      const updates = window.portScope.updates
      if (!updates) throw Error('Packaged update bridge missing')
      const updateStatus = await updates.status()
      if (updateStatus.simulated !== false) throw Error('Production build selected a simulated update provider')
      if (updateStatus.version !== ${JSON.stringify(expectedVersion)} || updateStatus.platform !== 'win32' || updateStatus.arch !== 'x64') throw Error('Packaged update environment/version is incorrect')
      if (updateStatus.canDownload || updateStatus.canInstall || updateStatus.canCancel) throw Error('Unsigned production update actions must be disabled')
      if (updateStatus.automaticChecks !== false) throw Error('Automatic update checks must default off in a new profile')
      const mustReject = async (action, description, validation = false) => {
        let error
        try { await action() } catch (caught) { error = caught }
        if (!error) throw Error('Production accepted ' + description)
        if (validation && !String(error.message).includes('Invalid update request')) throw Error('Unexpected validation result for ' + description + ': ' + error.message)
      }
      await mustReject(() => updates.check('available'), 'an update simulation scenario', true)
      await mustReject(() => updates.check({ url: 'http://127.0.0.1:9/' }), 'a renderer-supplied update source', true)
      await mustReject(() => updates.setAutomaticChecks('yes'), 'an invalid preference argument', true)
      await mustReject(() => updates.install('yes'), 'an invalid restart confirmation', true)
      await mustReject(() => updates.download(), 'an unsigned production update download')
      await mustReject(() => updates.install(true), 'a production update installation')
      get('[aria-label="Settings"]').click()
      await wait(() => document.querySelector('[aria-label="Application updates"] .update-actions'), 'loaded production update settings')
      const updatePanel = get('[aria-label="Application updates"]')
      if (updatePanel.querySelector('[aria-label="Update simulation scenario"]')) throw Error('Update simulation controls leaked into production')
      if (!updatePanel.textContent.includes(${JSON.stringify(expectedVersion)})) throw Error('Settings did not display the packaged version')
      for (const text of ['Download update', 'Restart and install']) {
        const button = [...updatePanel.querySelectorAll('button')].find(item => item.textContent.trim() === text)
        if (!button || !button.disabled) throw Error('Production control should be disabled: ' + text)
      }
      return 'Production update restrictions and IPC validation passed'
    })()`)
      await evaluate('saving-update-theme-and-sidebar-preferences', `(async () => {
      ${bootstrap}
      const updates = window.portScope.updates
      const automaticChecks = get('[aria-label="Application updates"] .update-preference input[type="checkbox"]')
      if (automaticChecks.checked || automaticChecks.disabled) throw Error('Automatic update preference is not ready in the new profile')
      automaticChecks.click()
      await wait(async () => (await updates.status()).automaticChecks === true, 'saved automatic update check preference')
      await wait(() => automaticChecks.checked && !automaticChecks.disabled, 'automatic update preference UI')
      get('[aria-label="Device workspace"]').click()
      if (document.documentElement.dataset.theme !== 'dark') throw Error('Unexpected initial theme')
      get('[aria-label="Toggle theme"]').click(); await wait(() => document.documentElement.dataset.theme === 'light', 'theme')
      get('[aria-label="Collapse navigation"]').click(); await wait(() => document.querySelector('[aria-label="Expand navigation"]'), 'sidebar')
      return 'Automatic update, theme and sidebar preferences saved'
    })()`)
    }
    setPhase('verifying-persisted-preference-file')
    verifyUpdatePreferenceFile()
    console.log(restart ? 'Theme, sidebar and automatic update check preferences persisted' : `Packaged simulator, production update restrictions and IPC validation passed; discovery: ${discovery}`)
    setPhase('requesting-window-close')
    const closeStarted = Date.now()
    let closeRequestError
    await call('Runtime.evaluate', { expression: 'window.close()' }).then(result => {
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
      record('window-close-acknowledged', { durationMs: Date.now() - closeStarted })
    }).catch(error => {
      // Destroying the target may close CDP before its evaluation reply. The
      // process must still exit with code 0 below; transport errors are recorded.
      closeRequestError = error.message
      record('window-close-request-error', { durationMs: Date.now() - closeStarted, error: error.message })
    })
    record('cdp-close-requested', { readyState: ws.readyState, durationSinceWindowCloseMs: Date.now() - closeStarted })
    ws.close()
    setPhase('waiting-for-process-exit')
    // The portable launcher also cleans its extracted copy after the window closes.
    const stop = Date.now() + (portable ? 120000 : 30000)
    while (!exited && Date.now() < stop) await sleep(100)
    if (!exited || exitCode !== 0) throw Error(`Packaged app did not shut down cleanly (run=${runName}; phase=${phase}; pid=${child.pid}; elapsedMs=${Date.now() - started}; closeElapsedMs=${Date.now() - closeStarted}; exited=${exited}; exitCode=${String(exitCode)}; signal=${String(exitSignal)}; closeRequestError=${closeRequestError || 'none'})`)
    setPhase('completed')
  } catch (error) {
    console.error('Packaged smoke lifecycle:', JSON.stringify(lifecycle))
    if (diagnostics) console.error(`Packaged application diagnostics:\n${diagnostics}`)
    throw error
  } finally {
    if (ws && ws.readyState !== WebSocket.CLOSED) { record('cleanup-cdp-close', { readyState: ws.readyState }); ws.close() }
    // A failed shutdown must remain observable. Do not terminate the process:
    // doing so destroys the evidence and can conceal application child leaks.
    if (!exited) record('application-still-running', { pid: child.pid })
  }
}
(async () => { await run(false); await run(true) })().catch(error => { console.error('Packaged smoke failed:', error.message); process.exitCode = 1 })
