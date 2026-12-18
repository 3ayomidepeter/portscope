const { spawn } = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')

const root = path.join(__dirname, '..')
const portable = process.argv[2] === '--portable'
const executable = portable ? path.join(root, 'release', `PortScope-${require('../package.json').version}-win-x64-portable.exe`) : path.join(root, 'release', 'win-unpacked', 'PortScope.exe')
if (!fs.existsSync(executable)) throw Error('The requested packaged executable is missing; build it first')
const profile = fs.mkdtempSync(path.join(root, 'release', 'smoke-profile-'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) })
})
async function run(restart) {
  const port = await freePort(), env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  // Packaged apps must ignore development renderer overrides.
  env.ELECTRON_RENDERER_URL = 'http://127.0.0.1:9/'
  const child = spawn(executable, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`], { env, cwd: path.dirname(executable), stdio: 'ignore', windowsHide: true })
  let exited = false, exitCode
  child.once('exit', code => { exited = true; exitCode = code })
  // The portable launcher must extract the app before Electron can start.
  const deadline = Date.now() + (portable ? 240000 : 60000)
  try {
    let page
    while (Date.now() < deadline && !page) {
      if (exited) throw Error(`Packaged app exited during startup (${exitCode})`)
      try { const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); page = list.find(item => item.type === 'page' && item.url.startsWith('file:')) } catch {}
      if (!page) await sleep(200)
    }
    if (!page) throw Error('Packaged renderer did not become available')
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
    let id = 0
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const request = ++id, timer = setTimeout(() => reject(Error(`CDP timeout: ${method}`)), 30000)
      const onMessage = event => { const message = JSON.parse(event.data); if (message.id !== request) return; clearTimeout(timer); ws.removeEventListener('message', onMessage); message.error ? reject(Error(message.error.message)) : resolve(message.result) }
      ws.addEventListener('message', onMessage); ws.send(JSON.stringify({ id: request, method, params }))
    })
    let ready = false
    const loadDeadline = Date.now() + 60000
    while (!ready && Date.now() < loadDeadline) {
      try { const state = await call('Runtime.evaluate', { expression: "document.readyState === 'complete' && location.protocol === 'file:' && !!document.querySelector('#root')", returnByValue: true }); ready = state.result?.value === true } catch {}
      if (!ready) await sleep(100)
    }
    if (!ready) throw Error('Packaged renderer did not finish loading')
    const expression = restart ? `(async () => {
      const end = Date.now() + 15000
      while ((!document.querySelector('[aria-label="Expand navigation"]') || document.documentElement.dataset.theme !== 'light') && Date.now() < end) await new Promise(r => setTimeout(r, 25))
      if (document.documentElement.dataset.theme !== 'light') throw Error('Theme preference did not persist')
      if (!document.querySelector('[aria-label="Expand navigation"]')) throw Error('Sidebar preference did not persist')
      return 'Preferences persisted'
    })()` : `(async () => {
      const get = selector => { const e = document.querySelector(selector); if (!e) throw Error('Missing ' + selector); return e }
      const wait = async (fn, what) => { const end = Date.now() + 15000; while (!fn()) { if (Date.now() > end) throw Error('Timed out: ' + what); await new Promise(r => setTimeout(r, 25)) } }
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
      if (document.documentElement.dataset.theme !== 'dark') throw Error('Unexpected initial theme')
      get('[aria-label="Toggle theme"]').click(); await wait(() => document.documentElement.dataset.theme === 'light', 'theme')
      get('[aria-label="Collapse navigation"]').click(); await wait(() => document.querySelector('[aria-label="Expand navigation"]'), 'sidebar')
      return discovery
    })()`
    const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    console.log(restart ? result.result.value : `Packaged simulator walkthrough passed; discovery: ${result.result.value}`)
    await call('Runtime.evaluate', { expression: 'window.close()' }).catch(() => {})
    ws.close()
    // The portable launcher also cleans its extracted copy after the window closes.
    const stop = Date.now() + (portable ? 120000 : 30000)
    while (!exited && Date.now() < stop) await sleep(100)
    if (!exited || exitCode !== 0) throw Error('Packaged app did not shut down cleanly')
  } finally { if (!exited) child.kill() }
}
(async () => { await run(false); await run(true) })().catch(error => { console.error('Packaged smoke failed:', error.message); process.exitCode = 1 })
