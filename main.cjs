const { app, BrowserWindow, ipcMain } = require('electron')
const path = require('node:path')
const createDevice = require('./device')
const createSerialDiscovery = require('./serial-discovery.cjs')
function openWindow() {
  const win = new BrowserWindow({
    width: 940, height: 680, minWidth: 640, minHeight: 540, autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false }
  })
  const dispatch = createDevice()
  const listPorts = createSerialDiscovery()
  win.webContents.setWindowOpenHandler(() => ({action:'deny'}))
  win.webContents.on('will-navigate', e => e.preventDefault())
  ipcMain.handle('device:action', (event, action) => {
    if (event.senderFrame !== win.webContents.mainFrame ||
        !['connect','disconnect','drop','PING','VERSION'].includes(action)) throw Error('Invalid request')
    return dispatch(action)
  })
  ipcMain.handle('ports:list', async (event, ...args) => {
    if (event.senderFrame !== win.webContents.mainFrame || args.length !== 0) throw Error('Invalid request')
    try { return await listPorts() } catch { throw Error('Serial discovery failed') }
  })
  win.on('closed', () => {
    ipcMain.removeHandler('device:action')
    ipcMain.removeHandler('ports:list')
  })
  win.loadFile('index.html')
}
app.whenReady().then(() => {
  openWindow()
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) openWindow() })
})
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
