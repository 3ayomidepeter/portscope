const { app, BrowserWindow, ipcMain } = require('electron')
const path = require('node:path')
const createDevice = require('./device')
function openWindow() {
  const win = new BrowserWindow({
    width: 940, height: 680, minWidth: 640, minHeight: 540, autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false }
  })
  const dispatch = createDevice()
  win.webContents.setWindowOpenHandler(() => ({action:'deny'}))
  win.webContents.on('will-navigate', e => e.preventDefault())
  ipcMain.handle('device:action', (event, action) => {
    if (event.senderFrame !== win.webContents.mainFrame ||
        !['connect','disconnect','drop','PING','VERSION'].includes(action)) throw Error('Invalid request')
    return dispatch(action)
  })
  win.on('closed', () => ipcMain.removeHandler('device:action'))
  win.loadFile('index.html')
}
app.whenReady().then(() => {
  openWindow()
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) openWindow() })
})
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
