// Isolated Electron walkthrough, deliberately absent from production entries.
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebPreferences } from 'electron'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { startSerialFixture, type SerialFixture } from './python-serial.cjs'
import { createNativeSession, type NativeSerialSession } from './serial-fixture'

const root = process.cwd()
const output = path.join(root, 'test-results/serial-integration')
if (process.platform !== 'linux') throw Error('Real serial Electron integration requires Linux; no substitute transport is available')
fs.mkdirSync(output, { recursive: true })
app.setPath('userData', fs.mkdtempSync(path.join(output, 'profile-')))
const channels = ['connect', 'disconnect', 'command', 'status'] as const
let fixture: SerialFixture | undefined, session: NativeSerialSession | undefined, win: BrowserWindow | undefined
let unsubscribe: (() => void) | undefined, cleanup: Promise<void> | undefined, phase = 'startup'
const evidence: Record<string, unknown> = { runtime: process.versions, platform: process.platform, architecture: process.arch, replies: [] }

async function waitFor(condition: () => boolean, label: string) {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() >= deadline) throw Error(`Timed out: ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
function publish() {
  if (win && !win.isDestroyed()) win.webContents.send('serial:fixture:state', session?.manager.state ?? 'disconnected')
}
async function openFixture() {
  fixture = await startSerialFixture({ args: ['--fragment-size', '2', '--fragment-delay-ms', '2'] })
  session = createNativeSession(fixture)
  unsubscribe = session.manager.subscribeState(publish)
  publish()
}
function assertClosed(value: NativeSerialSession) {
  assert.ok(value.handles.length > 0, 'Must have constructed a real serialport handle')
  for (const handle of value.handles) {
    assert.equal(handle.isOpen, false, 'Native handle must close')
    assert.equal(handle.listenerCount('data'), 0, 'Data subscription must detach')
    assert.equal(handle.listenerCount('error'), 0, 'Error subscription must detach')
    assert.equal(handle.listenerCount('close'), 0, 'Close subscription must detach')
  }
}
async function dispose() {
  if (cleanup) return cleanup
  cleanup = (async () => {
    unsubscribe?.()
    for (const channel of channels) ipcMain.removeHandler(`serial:fixture:${channel}`)
    const errors: unknown[] = []
    if (session) try { await session.manager.dispose(); assertClosed(session) } catch (error) { errors.push(error) }
    if (fixture) try { await fixture.stop() } catch (error) { errors.push(error) }
    if (errors.length) throw new AggregateError(errors, 'Serial Electron cleanup failed')
  })()
  return cleanup
}
app.on('window-all-closed', () => { /* Explicitly await native and Python cleanup before quit. */ })
const deadline = setTimeout(() => { void fail(Error(`Serial Electron walkthrough timed out during ${phase}`)) }, 90000)
let failing = false
async function fail(error: unknown) {
  if (failing) return
  failing = true
  clearTimeout(deadline)
  console.error(error)
  fs.writeFileSync(path.join(output, 'electron-failure.json'), JSON.stringify({ phase, error: String(error), fixture: fixture?.diagnostics() }, null, 2))
  try { await dispose() } catch (cleanupError) { console.error(cleanupError) }
  // Cleanup has already been awaited. Use Electron's explicit failure code;
  // process.exitCode alone does not establish app.quit()'s native exit status.
  app.exit(1)
}

app.whenReady().then(async () => {
  await openFixture()
  win = new BrowserWindow({ show: false, width: 900, height: 600, webPreferences: {
    preload: path.join(root, 'scripts/serial-smoke-preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false,
  } })
  const window = win
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  const validate = (event: IpcMainInvokeEvent, args: unknown[], count: number) => {
    if (window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || args.length !== count) throw Error('Invalid serial fixture IPC request')
    if (!session) throw Error('Fixture unavailable')
    return session
  }
  ipcMain.handle('serial:fixture:connect', (event, ...args) => validate(event, args, 0).manager.connect())
  ipcMain.handle('serial:fixture:disconnect', (event, ...args) => validate(event, args, 0).manager.disconnect())
  ipcMain.handle('serial:fixture:status', (event, ...args) => validate(event, args, 0).manager.state)
  ipcMain.handle('serial:fixture:command', (event, ...args: unknown[]) => {
    const value = validate(event, args, 1), command = args[0]
    if (typeof command !== 'string' || command.length > 512 || /[\x00-\x1f\x7f]/.test(command) || !/^(PING|VERSION|STATUS|INFO|UPTIME|HELP|ECHO(?: .*)?)$/.test(command)) throw Error('Invalid fixture command')
    return value.manager.command(command)
  })
  await window.loadFile(path.join(root, 'scripts/serial-smoke.html'))
  // Runtime diagnostic used by the existing smoke harnesses; Electron omits
  // this method from its public WebContents declaration.
  const preferences = (window.webContents as typeof window.webContents & { getLastWebPreferences(): WebPreferences }).getLastWebPreferences()
  assert.equal(preferences.sandbox, true)
  assert.equal(preferences.contextIsolation, true)
  assert.equal(preferences.nodeIntegration, false)
  const run = (source: string) => window.webContents.executeJavaScript(`(async () => {
    const read = selector => document.querySelector(selector)
    const wait = async (condition, label) => {
      const deadline = Date.now() + 5000
      while (!condition()) { if (Date.now() >= deadline) throw Error(label); await new Promise(resolve => setTimeout(resolve, 10)) }
    }
    ${source}
  })()`)
  phase = 'real serial UI connection'
  assert.equal(await run('return typeof window.require'), 'undefined')
  await run(`read('#connect').click(); await wait(() => read('#state').textContent === 'connected' && !read('#send').disabled, 'UI connection failed')`)
  const marker = `electron-pty-${randomUUID()}-é`
  const commands = ['PING', 'VERSION', 'STATUS', 'INFO', `ECHO ${marker}`, 'UPTIME', 'HELP']
  const replies: string[] = []
  for (const command of commands) {
    phase = `serial UI ${command.split(' ')[0]}`
    const reply: string = await run(`
      read('#command').value = ${JSON.stringify(command)}
      read('#reply').textContent = ''
      read('#send').click()
      await wait(() => !read('#send').disabled && (read('#reply').textContent || read('#error').textContent), 'Reply did not arrive')
      if (read('#error').textContent) throw Error(read('#error').textContent)
      return read('#reply').textContent
    `)
    replies.push(reply)
    await waitFor(() => fixture!.events.some(event => event.command === command && event.reply === reply), 'independent Python trace confirms response')
  }
  assert.equal(replies[0], 'PONG')
  assert.equal(replies[1], 'FW 1.0.0')
  assert.equal(replies[2], 'STATE READY')
  assert.equal(JSON.parse(replies[3].slice(5)).id, 'EMU-001')
  assert.equal(replies[4], `ECHO ${marker}`)
  assert.match(replies[5], /^UPTIME \d+$/)
  assert.equal(replies[6], 'COMMANDS PING VERSION STATUS INFO UPTIME ECHO HELP')
  const expectedTx = commands.reduce((total, line) => total + Buffer.byteLength(line + '\n'), 0)
  const expectedRx = replies.reduce((total, line) => total + Buffer.byteLength(line + '\n'), 0)
  await waitFor(() => session!.counters.txBytes === expectedTx && session!.counters.rxBytes === expectedRx, 'native write callbacks and byte totals')
  assert.equal(session!.counters.txBytes, expectedTx)
  assert.equal(session!.counters.rxBytes, expectedRx)
  evidence.replies = replies
  evidence.counters = { ...session!.counters }
  evidence.firstPid = fixture!.pid
  phase = 'external emulator stop and native loss'
  assert.equal((await fixture!.stop()).code, 0)
  await run(`await wait(() => ['lost', 'error'].includes(read('#state').textContent), 'PTY closure did not reach UI'); if (!read('#send').disabled) throw Error('Send remained enabled after loss')`)
  unsubscribe?.()
  await session!.manager.dispose()
  assertClosed(session!)
  assert.ok(fixture!.events.some(event => event.event === 'stopped' && event.openHandles === 0), 'Python must report closed descriptors')
  assert.equal(fs.existsSync(fixture!.path), false)
  assert.equal(fs.existsSync(fixture!.emulatorPath), false)
  evidence.firstFixture = fixture!.diagnostics()
  phase = 'new PTY fixture and reconnection'
  await openFixture()
  evidence.restartedPid = fixture!.pid
  assert.notEqual(evidence.restartedPid, evidence.firstPid)
  await run(`await wait(() => !read('#connect').disabled, 'Reconnect disabled'); read('#connect').click(); await wait(() => !read('#send').disabled, 'Reconnect failed')`)
  await run(`read('#command').value = 'PING'; read('#reply').textContent = ''; read('#send').click(); await wait(() => read('#reply').textContent === 'PONG' && !read('#send').disabled, 'Reconnected PING failed')`)
  await run(`read('#disconnect').click(); await wait(() => read('#state').textContent === 'disconnected' && !read('#connect').disabled, 'Disconnect failed')`)
  phase = 'shutdown'
  await dispose()
  assert.ok(fixture!.events.some(event => event.event === 'stopped' && event.openHandles === 0))
  assert.equal(fs.existsSync(fixture!.path), false)
  assert.equal(fs.existsSync(fixture!.emulatorPath), false)
  evidence.result = 'passed'
  evidence.fixtureExit = await fixture!.exited
  evidence.restartedFixture = fixture!.diagnostics()
  fs.writeFileSync(path.join(output, 'electron-evidence.json'), JSON.stringify(evidence, null, 2))
  clearTimeout(deadline)
  window.close()
  console.log('PASS: Electron sandboxed fixture UI -> preload -> IPC -> ConnectionManager -> LineSession -> SerialTransport -> native serialport -> Linux PTYs -> Python/PySerial; all seven commands, bytes, loss/reconnection and cleanup')
  app.quit()
}).catch(fail)
