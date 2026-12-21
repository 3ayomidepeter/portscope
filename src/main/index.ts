import { app, BrowserWindow, ipcMain, dialog } from 'electron'
import { join } from 'node:path'
import { actions, type Action } from '../shared/contracts'
import { createHardwareDiscovery } from './services/hardware-discovery'
import { registerDiscoveryIpc } from './ipc/discovery'
import { DeviceMonitor } from './services/device-monitor'
import { attachDeviceChangeListener } from './services/device-change-source'
import { ConnectionManager } from './services/connection-manager'
import { ExternalEmulatorService } from './services/external-emulator'
import { registerExternalEmulatorIpc } from './ipc/external-emulator'
import { FirmwareTransferService } from './services/firmware-transfer'
import { TcpTransport } from './services/tcp-transport'
import { registerFirmwareIpc } from './ipc/firmware'
import type { SimulationSettings } from './services/transports'
import { createUpdateController } from './services/update-provider-factory'
import { registerUpdateIpc } from './ipc/updates'
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'

function openWindow() {
  const win = new BrowserWindow({ width: 1200, height: 800, minWidth: 640, minHeight: 540, autoHideMenuBar: true, icon: join(__dirname, process.platform === 'linux' ? '../../assets/icons/256.png' : '../../assets/portscope.ico'),
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const manager = new ConnectionManager(), externalEmulator = new ExternalEmulatorService(), discovery = createHardwareDiscovery()
  const removeEmulatorIpc = registerExternalEmulatorIpc(ipcMain, win.webContents, externalEmulator)
  const firmware = new FirmwareTransferService({ enabled: !app.isPackaged,
    journalPath: join(app.getPath('userData'), 'development-firmware-checkpoint.json'),
    createTransport: () => new TcpTransport(externalEmulator.snapshot().port),
    config: () => {
      const emulator = externalEmulator.snapshot()
      if (emulator.state !== 'connected') throw Error('Connect the external Python emulator before transferring firmware')
      return { path: `127.0.0.1:${emulator.port}`, baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs: 5000 }
    },
  })
  const removeFirmwareIpc = registerFirmwareIpc(ipcMain, win.webContents, firmware, async () => {
    const result = await dialog.showOpenDialog(win, { title: 'Select development emulator firmware', properties: ['openFile'], filters: [{ name: 'PortScope development firmware', extensions: ['psfw'] }] })
    return result.canceled ? undefined : result.filePaths[0]
  })
  const unsubscribeFirmwareConnection = externalEmulator.subscribe(snapshot => { if (snapshot.state !== 'connected' && firmware.isActive) void firmware.interrupt('External emulator connection lost or disconnected').catch(() => {}) })
  let firmwareClosing = false
  win.on('close', event => {
    if (!firmware.isActive) return
    event.preventDefault()
    if (!firmwareClosing) { firmwareClosing = true; void firmware.dispose().catch(error => { console.error('Firmware shutdown cleanup failed', error) }).finally(() => win.close()) }
  })
  const disposeSessions = () => { void manager.dispose().catch(() => {}); void externalEmulator.dispose().catch(() => {}); void firmware.dispose().catch(() => {}) }
  app.once('will-quit', disposeSessions)
  const monitor = new DeviceMonitor(discovery, { subscribeChanges: listener => attachDeviceChangeListener(win, listener) })
  const removeDiscoveryIpc = registerDiscoveryIpc(ipcMain, win.webContents, async () => {
    const snapshot = await monitor.refresh()
    if (snapshot.error) throw Error(snapshot.error)
    return snapshot
  }, monitor)
  const disposeMonitoring = () => { removeDiscoveryIpc(); monitor.dispose() }
  app.once('will-quit', disposeMonitoring)
  monitor.start()
  const preferenceFile = join(app.getPath('userData'), 'update-preference.json')
  let automaticChecks = false
  try { automaticChecks = JSON.parse(readFileSync(preferenceFile, 'utf8')).automaticChecks === true } catch { /* use default */ }
  const saveUpdatePreference = (enabled: boolean) => {
    mkdirSync(app.getPath('userData'), { recursive: true })
    writeFileSync(`${preferenceFile}.tmp`, JSON.stringify({ automaticChecks: enabled }))
    renameSync(`${preferenceFile}.tmp`, preferenceFile)
  }
  let distribution: unknown
  try { distribution = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')).portscopeDistribution } catch { /* Unknown distributions use manual updates. */ }
  const updates = createUpdateController({ packaged: app.isPackaged, version: app.getVersion(), platform: process.platform, arch: process.arch, distribution, portable: !!process.env.PORTABLE_EXECUTABLE_FILE, appImage: !!process.env.APPIMAGE }, () => ['connecting', 'connected', 'disconnecting'].includes(manager.state) || externalEmulator.isActive || firmware.isActive, saveUpdatePreference, automaticChecks)
  const removeUpdateIpc = registerUpdateIpc(ipcMain, win.webContents, updates, app.isPackaged, async () => {
    const result = await dialog.showMessageBox(win, { type: 'question', title: 'PortScope update', message: updates.status().simulated ? 'Confirm simulated restart? The application will remain open.' : 'Restart PortScope and install the verified update?', buttons: ['Cancel', 'Restart and install'], defaultId: 0, cancelId: 0, noLink: true })
    return result.response === 1
  })
  if (automaticChecks && updates.status().canCheck) void updates.check().catch(() => {})
  const unsubscribeState = manager.subscribeState(state => { if (!win.webContents.isDestroyed()) win.webContents.send('simulator:state', state) })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  ipcMain.handle('device:action', (event, ...args: unknown[]) => {
    if (event.senderFrame !== win.webContents.mainFrame || args.length !== 1 || !actions.includes(args[0] as Action)) throw Error('Invalid request')
    return manager.action(args[0] as Action)
  })
  ipcMain.handle('simulator:command', (event, ...args: unknown[]) => {
    if (event.senderFrame !== win.webContents.mainFrame || args.length !== 1 || typeof args[0] !== 'string' || !args[0].trim() || args[0].length > 512 || /[\r\n\0]/.test(args[0])) throw Error('Invalid request')
    return manager.command(args[0])
  })
  ipcMain.handle('simulator:settings', (event, ...args: unknown[]) => {
    if (event.senderFrame !== win.webContents.mainFrame || args.length !== 1 || !args[0] || typeof args[0] !== 'object' || Array.isArray(args[0])) throw Error('Invalid request')
    manager.configure(args[0] as SimulationSettings)
  })
  win.on('closed', () => { unsubscribeState(); unsubscribeFirmwareConnection(); removeFirmwareIpc(); app.off('will-quit', disposeMonitoring); app.off('will-quit', disposeSessions); disposeMonitoring(); removeUpdateIpc(); updates.dispose(); removeEmulatorIpc(); disposeSessions(); for (const channel of ['device:action', 'simulator:command', 'simulator:settings']) ipcMain.removeHandler(channel) })
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}
app.whenReady().then(() => { openWindow(); app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) openWindow() }) })
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
