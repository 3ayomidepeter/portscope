import { contextBridge, ipcRenderer } from 'electron'
import type { PortScopeAPI } from '../shared/contracts'
const api: PortScopeAPI = { send: action => ipcRenderer.invoke('device:action', action), listPorts: () => ipcRenderer.invoke('ports:list') }
contextBridge.exposeInMainWorld('portScope', api)
