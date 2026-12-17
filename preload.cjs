const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('portScope', {
  send: action => ipcRenderer.invoke('device:action', action)
})
