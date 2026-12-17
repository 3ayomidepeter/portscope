import { contextBridge, ipcRenderer } from 'electron'
import type { PortScopeAPI } from '../shared/contracts'
const api: PortScopeAPI = { send: action => ipcRenderer.invoke('device:action', action), command: input => ipcRenderer.invoke('simulator:command', input), configureSimulator: settings => ipcRenderer.invoke('simulator:settings', settings), onSimulatorState: listener => { const handler = (_event: Electron.IpcRendererEvent, state: import('../shared/contracts/transport').ConnectionState) => listener(state); ipcRenderer.on('simulator:state', handler); return () => ipcRenderer.removeListener('simulator:state', handler) }, listPorts: () => ipcRenderer.invoke('ports:list') }
contextBridge.exposeInMainWorld('portScope', api)
