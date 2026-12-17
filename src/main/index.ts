import { app, BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import { createSimulator } from '../shared/simulator'
import { actions, type Action } from '../shared/contracts'
import { createDiscovery } from './services/discovery'

function openWindow() {
  const win = new BrowserWindow({ width: 1200, height: 800, minWidth: 640, minHeight: 540, autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const dispatch = createSimulator(), list = createDiscovery()
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', event => event.preventDefault())
  ipcMain.handle('device:action', (event, ...args: unknown[]) => {
    if (event.senderFrame !== win.webContents.mainFrame || args.length !== 1 || !actions.includes(args[0] as Action)) throw Error('Invalid request')
    return dispatch(args[0] as Action)
  })
  ipcMain.handle('ports:list', async (event, ...args: unknown[]) => {
    if (event.senderFrame !== win.webContents.mainFrame || args.length) throw Error('Invalid request')
    try { return await list() } catch { throw Error('Serial discovery failed') }
  })
  win.on('closed', () => { ipcMain.removeHandler('device:action'); ipcMain.removeHandler('ports:list') })
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}
app.whenReady().then(() => { openWindow(); app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) openWindow() }) })
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
