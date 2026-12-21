import { contextBridge, ipcRenderer } from 'electron'
import type { PortScopeAPI } from '../shared/contracts'
const api: PortScopeAPI = { send: action => ipcRenderer.invoke('device:action', action), command: input => ipcRenderer.invoke('simulator:command', input), configureSimulator: settings => ipcRenderer.invoke('simulator:settings', settings), onSimulatorState: listener => { const handler = (_event: Electron.IpcRendererEvent, state: import('../shared/contracts/transport').ConnectionState) => listener(state); ipcRenderer.on('simulator:state', handler); return () => ipcRenderer.removeListener('simulator:state', handler) }, listPorts: () => ipcRenderer.invoke('ports:list'), updates: { status: () => ipcRenderer.invoke('updates:status'), check: scenario => ipcRenderer.invoke('updates:check', scenario), download: () => ipcRenderer.invoke('updates:download'), cancelDownload: () => ipcRenderer.invoke('updates:cancel'), install: confirm => ipcRenderer.invoke('updates:install', confirm), setAutomaticChecks: enabled => ipcRenderer.invoke('updates:preference', enabled) } }
api.discoverPorts = () => ipcRenderer.invoke('ports:discover')
api.firmware = {
  status: () => ipcRenderer.invoke('firmware:status'),
  selectPackage: () => ipcRenderer.invoke('firmware:select'),
  start: options => ipcRenderer.invoke('firmware:start', options),
  resume: () => ipcRenderer.invoke('firmware:resume'),
  cancel: () => ipcRenderer.invoke('firmware:cancel'),
  onState: listener => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: import('../shared/contracts/firmware').FirmwareSnapshot) => listener(snapshot)
    ipcRenderer.on('firmware:state', handler)
    return () => ipcRenderer.removeListener('firmware:state', handler)
  }
}
api.externalEmulator = {
  connect: config => ipcRenderer.invoke('emulator:connect', config),
  disconnect: () => ipcRenderer.invoke('emulator:disconnect'),
  command: input => ipcRenderer.invoke('emulator:command', input),
  status: () => ipcRenderer.invoke('emulator:status'),
  onState: listener => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: import('../shared/contracts/emulator').ExternalEmulatorSnapshot) => listener(snapshot)
    ipcRenderer.on('emulator:state', handler)
    return () => ipcRenderer.removeListener('emulator:state', handler)
  }
}
api.getDeviceSnapshot = () => ipcRenderer.invoke('ports:snapshot')
api.onDevicesChanged = listener => {
  const handler = (_event: Electron.IpcRendererEvent, snapshot: import('../shared/contracts').DeviceSnapshot) => listener(snapshot)
  ipcRenderer.on('ports:changed', handler)
  return () => ipcRenderer.removeListener('ports:changed', handler)
}
contextBridge.exposeInMainWorld('portScope', api)
