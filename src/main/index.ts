import { app, BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import { actions, type Action } from '../shared/contracts'
import { createDiscovery } from './services/discovery'
import { ConnectionManager } from './services/connection-manager'
import type { SimulationSettings } from './services/transports'

function openWindow() {
  const win = new BrowserWindow({ width: 1200, height: 800, minWidth: 640, minHeight: 540, autoHideMenuBar: true, icon: join(__dirname, process.platform === 'linux' ? '../../assets/icons/256.png' : '../../assets/portscope.ico'),
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const manager = new ConnectionManager(), list = createDiscovery()
  const unsubscribeState = manager.subscribeState(state => { if (!win.webContents.isDestroyed()) win.webContents.send('simulator:state', state) })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  ipcMain.handle('device:action', (event, ...args: unknown[]) => {
    if (event.senderFrame !== win.webContents.mainFrame || args.length !== 1 || !actions.includes(args[0] as Action)) throw Error('Invalid request')
    return manager.action(args[0] as Action)
  })
  ipcMain.handle('ports:list', async (event, ...args: unknown[]) => {
    if (event.senderFrame !== win.webContents.mainFrame || args.length) throw Error('Invalid request')
    try { return await list() } catch { throw Error('Serial discovery failed') }
  })
  ipcMain.handle('simulator:command', (event, ...args: unknown[]) => {
    if (event.senderFrame !== win.webContents.mainFrame || args.length !== 1 || typeof args[0] !== 'string' || !args[0].trim() || args[0].length > 512 || /[\r\n\0]/.test(args[0])) throw Error('Invalid request')
    return manager.command(args[0])
  })
  ipcMain.handle('simulator:settings', (event, ...args: unknown[]) => {
    if (event.senderFrame !== win.webContents.mainFrame || args.length !== 1 || !args[0] || typeof args[0] !== 'object' || Array.isArray(args[0])) throw Error('Invalid request')
    manager.configure(args[0] as SimulationSettings)
  })
  win.on('closed', () => { unsubscribeState(); void manager.dispose().catch(() => {}); ipcMain.removeHandler('device:action'); ipcMain.removeHandler('ports:list'); ipcMain.removeHandler('simulator:command'); ipcMain.removeHandler('simulator:settings') })
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}
app.whenReady().then(() => { openWindow(); app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) openWindow() }) })
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
