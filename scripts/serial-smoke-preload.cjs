// Only the dedicated serial test window loads this bridge. No endpoint API.
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('serialFixture', {
  connect: () => ipcRenderer.invoke('serial:fixture:connect'),
  disconnect: () => ipcRenderer.invoke('serial:fixture:disconnect'),
  command: command => ipcRenderer.invoke('serial:fixture:command', command),
  status: () => ipcRenderer.invoke('serial:fixture:status'),
  onState: listener => {
    const handler = (_event, state) => listener(state)
    ipcRenderer.on('serial:fixture:state', handler)
    return () => ipcRenderer.removeListener('serial:fixture:state', handler)
  },
})
