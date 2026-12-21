import { useEffect, useRef, useState } from 'react'
import { Activity, Cable, ChevronLeft, ChevronRight, Clipboard, Cpu, Moon, Network, RefreshCw, Search, Smartphone, Sun, Terminal, Trash2, Usb } from 'lucide-react'
import { createSimulator } from '../../shared/simulator'
import type { Action, DeviceSnapshot, HardwareEvent, DiscoverySource, PortInfo, Status, SimulationSettings } from '../../shared/contracts'
import type { UsbDevice, UsbSnapshot } from '../../shared/contracts/usb'
import { SerialConfiguration } from './SerialConfiguration'
import { UpdateSettings } from './UpdateSettings'
import { UsbInspector, usbClassification, usbName } from './UsbInspector'
import { ExternalEmulatorInspector } from './ExternalEmulatorInspector'
import { emulatorStateLabels, useExternalEmulator } from './hooks/useExternalEmulator'
import { FirmwareUpdates } from './FirmwareUpdates'
import { useFirmware } from './hooks/useFirmware'

type Entry = { id: number; time: string; category: 'info' | 'transmitted' | 'received' | 'error' | 'hardware'; message: string; prefix?: string }
type VisiblePort = PortInfo & { deviceKey?: string }
const portKey = (port: VisiblePort) => port.deviceKey ?? `legacy:${port.path}`
const discoverySourceLabels: Record<DiscoverySource, string> = { serialport: 'SerialPort', 'win32-serialport': 'CIM serial', 'win32-potsmodem': 'CIM modem' }
const categoryLabels = { serial: 'Serial device', 'usb-modem': 'USB modem', management: 'Management interface', unknown: 'Unknown device' }
const categoryLabel = (port?: PortInfo) => categoryLabels[port?.category ?? 'unknown']
const transportLabel = (port?: PortInfo) => port?.transport === 'usb' ? 'USB · serial interface' : port?.transport === 'serial' ? 'Serial' : 'Unknown'
function PhysicalDeviceIcon({ port }: { port?: PortInfo }) { return port?.category === 'usb-modem' ? <Smartphone size={17}/> : port?.category === 'management' ? <Cpu size={17}/> : <Cable size={17}/> }
function physicalDetails(port?: PortInfo): string[][] {
  const details = [['Connection status', 'Not connected'], ['Device category', categoryLabel(port)], ['Transport', transportLabel(port)], ['Port path', port?.path || 'Unavailable'], ['Discovery source', port?.sources?.map(source => discoverySourceLabels[source]).join(', ') || 'Not reported'], ['OS device status', port?.status || 'Not reported']]
  const hardware: [string, string | undefined][] = [['Manufacturer', port?.manufacturer], ['Vendor ID', port?.vendorId], ['Product ID', port?.productId]]
  for (const [label, value] of hardware) if (value) details.push([label, value])
  return details
}
function MetadataConflicts({ port }: { port?: PortInfo }) {
  if (!port?.conflicts?.length) return null
  return <details className="metadata-conflicts"><summary>Conflicting discovery metadata ({port.conflicts.length})</summary><p>Providers reported different values. The selected values above follow a stable source preference; all alternatives are retained below.</p><ul>{port.conflicts.map(conflict => <li key={conflict.field}><strong>{conflict.field}</strong><ul>{conflict.values.map(value => <li key={`${value.source}:${value.value}`}>{discoverySourceLabels[value.source]}: {value.value}</li>)}</ul></li>)}</ul></details>
}
function hardwareMessage(event: HardwareEvent): string {
  const kind = event.scope === 'usb' ? 'USB device' : 'Device'
  switch (event.type) {
    case 'detected': return `${kind} detected: ${event.path}`
    case 'removed': return `${kind} removed: ${event.path}`
    case 'reconnected': return `${kind} reconnected: ${event.path}${event.previousPath && event.previousPath !== event.path ? ` (previously ${event.previousPath})` : ''}`
    case 'updated': return `${kind} metadata updated: ${event.path}`
    case 'discovery-failed': return `${kind} discovery failure. Previous device observations are retained; see discovery status.`
  }
}
export default function App() {
  const fallback = useRef(createSimulator())
  const desktop = Boolean(window.portScope)
  const api = window.portScope ?? { send: async (action: Action) => fallback.current(action), command: async (input: string) => fallback.current.command(input), listPorts: async (): Promise<PortInfo[]> => { throw Error('Unavailable') } }
  const [theme, setTheme] = useState(() => localStorage.getItem('portscope-theme') === 'light' ? 'light' : 'dark')
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('portscope-sidebar') === 'collapsed')
  const [active, setActive] = useState('workspace')
  const [applicationVersion, setApplicationVersion] = useState('0.1.0')
  const [consoleOpen, setConsoleOpen] = useState(true)
  const [consoleHeight, setConsoleHeight] = useState(220)
  const [deviceSearch, setDeviceSearch] = useState('')
  const [sessionStart, setSessionStart] = useState<number | null>(null)
  const [elapsed, setElapsed] = useState(0)
  const [selected, setSelected] = useState('simulator')
  const [selectedPath, setSelectedPath] = useState('')
  const [status, setStatus] = useState<Status>('Offline')
  const [version, setVersion] = useState('—')
  const [busy, setBusy] = useState(false)
  const [ports, setPorts] = useState<VisiblePort[]>([])
  const [usbSnapshot, setUsbSnapshot] = useState<UsbSnapshot>()
  const [stalePaths, setStalePaths] = useState<string[]>([])
  const [monitoring, setMonitoring] = useState<'native' | 'polling' | undefined>()
  const [loading, setLoading] = useState(false)
  const [discovery, setDiscovery] = useState(desktop ? 'Select refresh to discover ports.' : 'Physical discovery unavailable in browser Simulator preview.')
  const [lastRefresh, setLastRefresh] = useState('Never')
  const [discoveryWarnings, setDiscoveryWarnings] = useState<string[]>([])
  const [logs, setLogs] = useState<Entry[]>([])
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [autoScroll, setAutoScroll] = useState(true)
  const [copyStatus, setCopyStatus] = useState('')
  const [command, setCommand] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const [historyIndex, setHistoryIndex] = useState(0)
  const [emulatorCommand, setEmulatorCommand] = useState('')
  const [emulatorHistory, setEmulatorHistory] = useState<string[]>([])
  const [emulatorHistoryIndex, setEmulatorHistoryIndex] = useState(0)
  const [format, setFormat] = useState<'ascii' | 'hex'>('ascii')
  const [paused, setPaused] = useState(false)
  const [pausedLogs, setPausedLogs] = useState<Entry[]>([])
  const [counts, setCounts] = useState({ tx: 0, rx: 0 })
  const [simulation, setSimulation] = useState<SimulationSettings>({ latencyMs: 10, fragment: false, combined: false, timeout: false, disconnect: false, failConnect: false, lineEnding: 'lf' })
  const refreshLock = useRef(false), commandLock = useRef(false), hasResults = useRef(false), logEnd = useRef<HTMLDivElement>(null), sequence = useRef(0)
  const snapshotRevision = useRef(-1), lastHardwareEvent = useRef(0)
  const emulator = useExternalEmulator(window.portScope?.externalEmulator, write)
  const firmware = useFirmware(window.portScope?.firmware)
  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem('portscope-theme', theme) }, [theme])
  useEffect(() => { localStorage.setItem('portscope-sidebar', collapsed ? 'collapsed' : 'expanded') }, [collapsed])
  useEffect(() => { if (!sessionStart) return; const timer = setInterval(() => setElapsed(Math.floor((Date.now() - sessionStart) / 1000)), 1000); return () => clearInterval(timer) }, [sessionStart])
  useEffect(() => {
    const monitor = window.portScope
    if (!monitor?.getDeviceSnapshot || !monitor.onDevicesChanged) { if (desktop) void refresh(); return }
    let mounted = true
    const receive = (snapshot: DeviceSnapshot) => { if (mounted) applySnapshot(snapshot) }
    // Subscribe first so an event during the initial snapshot request cannot be lost.
    const unsubscribe = monitor.onDevicesChanged(receive)
    void monitor.getDeviceSnapshot().then(receive).catch(() => {
      if (mounted && snapshotRevision.current <= 0) { setLoading(false); setDiscovery('Discovery failed. Retry using Refresh devices.') }
    })
    return () => { mounted = false; unsubscribe() }
  }, [])
  useEffect(() => {
    let mounted = true
    void window.portScope?.updates?.status().then(snapshot => { if (mounted) setApplicationVersion(snapshot.version) }).catch(() => {})
    return () => { mounted = false }
  }, [])
  useEffect(() => window.portScope?.onSimulatorState?.(state => { if (state === 'connected') setStatus('Connected'); else if (state === 'lost' || state === 'error') { setStatus('Connection lost'); setVersion('—') } else if (state === 'disconnected') { setStatus('Offline'); setVersion('—') } }), [])
  useEffect(() => { if (autoScroll) logEnd.current?.scrollIntoView?.({ block: 'end' }) }, [logs, autoScroll, query, filter])
  function write(category: Entry['category'], message: string, prefix?: string) { setLogs(old => [...old, { id: ++sequence.current, time: new Date().toLocaleTimeString(), category, message, prefix }].slice(-500)) }
  function applySnapshot(snapshot: DeviceSnapshot) {
    if (snapshot.revision < snapshotRevision.current) return
    if (snapshot.completedAt && !snapshot.error) setLastRefresh(new Date(snapshot.completedAt).toLocaleString())
    setLoading(!snapshot.completedAt && !snapshot.error)
    if (snapshot.revision === snapshotRevision.current) return
    snapshotRevision.current = snapshot.revision
    setPorts(snapshot.ports); setStalePaths(snapshot.stalePaths); setMonitoring(snapshot.monitoring); setUsbSnapshot(snapshot.usb)
    hasResults.current ||= Boolean(snapshot.completedAt && !snapshot.error)
    setDiscovery(snapshot.error
      ? 'Discovery failed. Previous device observations are retained. Retry using Refresh devices.'
      : !snapshot.completedAt ? 'Discovering serial ports…'
      : snapshot.ports.length ? `${snapshot.ports.length} serial ${snapshot.ports.length === 1 ? 'port' : 'ports'} found.` : 'No serial ports found (0).')
    setDiscoveryWarnings(snapshot.providers.filter(provider => provider.status !== 'ok').map(provider => `${discoverySourceLabels[provider.source]}: ${provider.status === 'timeout' ? 'discovery timed out' : 'discovery failed'}${provider.message ? ` (${provider.message})` : ''}.`))
    const events = snapshot.events.filter(event => event.id > lastHardwareEvent.current)
    if (events.length) {
      lastHardwareEvent.current = Math.max(...events.map(event => event.id))
      const entries: Entry[] = events.map(event => ({ id: ++sequence.current, time: new Date(event.time).toLocaleTimeString(), category: 'hardware', message: hardwareMessage(event) }))
      setLogs(old => [...old, ...entries].slice(-500))
    }
  }
  async function send(action: Action) {
    if (commandLock.current) return
    commandLock.current = true; setBusy(true)
    try { if (action === 'PING' || action === 'VERSION') write('transmitted', action); const result = await api.send(action); setStatus(result.status); setVersion(result.version); if (action === 'connect' && result.status === 'Connected') { setSessionStart(Date.now()); setElapsed(0) } else if (result.status !== 'Connected') { setSessionStart(null); setElapsed(0) }; write(action === 'PING' || action === 'VERSION' ? 'received' : 'info', result.reply, `${action} → `) }
    catch (error) { setStatus('Connection lost'); setVersion('—'); write('error', error instanceof Error ? error.message : 'Device request failed.') }
    finally { commandLock.current = false; setBusy(false) }
  }
  async function sendCommand() {
    const input = isExternal ? emulatorCommand : command.trim()
    if (!input.trim() || input.length > 512 || /[\r\n\0]/.test(input)) return
    if (isExternal) {
      if (!externalOnline || emulator.busy) return
      setEmulatorCommand(''); setEmulatorHistory(old => [...old, input].slice(-100)); setEmulatorHistoryIndex(Math.min(emulatorHistory.length + 1, 100))
      await emulator.command(input); return
    }
    if (!online || !isSimulator || commandLock.current) return
    commandLock.current = true; setBusy(true); setCommand('')
    setHistory(old => [...old, input].slice(-100)); setHistoryIndex(Math.min(history.length + 1, 100))
    const encoder = new TextEncoder(), tx = encoder.encode(input)
    setCounts(old => ({ ...old, tx: old.tx + tx.length })); write('transmitted', input)
    try { const result = await api.command(input); setStatus(result.status); setVersion(result.version); setCounts(old => ({ ...old, rx: old.rx + encoder.encode(result.reply).length })); write('received', result.reply) }
    catch (error) { setStatus('Connection lost'); setVersion('—'); write('error', error instanceof Error ? error.message : 'Simulator request failed.') }
    finally { commandLock.current = false; setBusy(false) }
  }
  async function refresh() {
    if (!desktop || refreshLock.current) return
    const monitored = Boolean(window.portScope?.getDeviceSnapshot && window.portScope.onDevicesChanged)
    refreshLock.current = true; setLoading(true)
    if (!monitored) setDiscovery('Discovering serial ports…')
    try {
      const discoverPorts = window.portScope?.discoverPorts
      const report = discoverPorts ? await discoverPorts() : undefined
      if (monitored) { applySnapshot(await window.portScope!.getDeviceSnapshot!()); return }
      const result = report?.ports ?? await api.listPorts()
      setPorts(result); hasResults.current = true
      setLastRefresh(new Date(report?.completedAt ?? Date.now()).toLocaleString())
      setDiscovery(result.length ? `${result.length} serial ${result.length === 1 ? 'port' : 'ports'} found.` : 'No serial ports found (0).')
      setDiscoveryWarnings(report?.providers.filter(provider => provider.status !== 'ok').map(provider => `${discoverySourceLabels[provider.source]}: ${provider.status === 'timeout' ? 'discovery timed out' : 'discovery failed'}${provider.message ? ` (${provider.message})` : ''}.`) ?? [])
    }
    catch { setDiscovery('Discovery failed. Retry using Refresh devices.' + (hasResults.current ? ' Previous results are stale.' : '')) }
    finally { refreshLock.current = false; setLoading(false) }
  }
  const usbDevices = usbSnapshot?.devices ?? [], selectedUsb = usbDevices.find(device => `usb:${device.deviceKey}` === selected)
  const port = ports.find(p => portKey(p) === selected), isSimulator = selected === 'simulator', isExternal = selected === 'external-emulator', isUsb = selected.startsWith('usb:'), online = status === 'Connected'
  const externalOnline = emulator.snapshot.state === 'connected', terminalReady = isExternal ? externalOnline && !emulator.busy : isSimulator && online && !busy
  const terminalCommand = isExternal ? emulatorCommand : command, setTerminalCommand = isExternal ? setEmulatorCommand : setCommand
  const terminalHistory = isExternal ? emulatorHistory : history, terminalHistoryIndex = isExternal ? emulatorHistoryIndex : historyIndex, setTerminalHistoryIndex = isExternal ? setEmulatorHistoryIndex : setHistoryIndex
  const terminalCounts = isExternal ? { tx: emulator.snapshot.txBytes, rx: emulator.snapshot.rxBytes } : counts
  const removed = !isSimulator && !isExternal && (isUsb ? !selectedUsb : !port), stale = isUsb ? Boolean(usbSnapshot?.stale) : Boolean(port && stalePaths.includes(port.path))
  useEffect(() => { if (port) setSelectedPath(port.path) }, [port?.path])
  useEffect(() => { if (selectedUsb) setSelectedPath(usbName(selectedUsb)) }, [selectedUsb?.name])
  function selectPort(next: VisiblePort) { setSelected(portKey(next)); setSelectedPath(next.path) }
  function selectUsb(next: UsbDevice) { setSelected(`usb:${next.deviceKey}`); setSelectedPath(usbName(next)) }
  const display = (entry: Entry) => format === 'hex' && (entry.category === 'transmitted' || entry.category === 'received') ? (entry.prefix ?? '') + Array.from(new TextEncoder().encode(entry.message), byte => byte.toString(16).padStart(2, '0')).join(' ').toUpperCase() : (entry.prefix ?? '') + entry.message
  const filtered = (paused ? pausedLogs : logs).filter(entry => (filter === 'all' || entry.category === filter) && `${entry.category} ${display(entry)}`.toLowerCase().includes(query.toLowerCase()))
  async function copy() { try { await navigator.clipboard.writeText(filtered.map(e => `${e.time} [${e.category}] ${display(e)}`).join('\n')); setCopyStatus('Copied') } catch { setCopyStatus('Copy failed') } }
  async function applySimulation() { try { if (!window.portScope?.configureSimulator) throw Error('Settings are available in Electron only'); await window.portScope.configureSimulator(simulation); write('info', 'Simulator settings saved for next connection') } catch (error) { write('error', error instanceof Error ? error.message : 'Settings failed') } }
  function navigate(id: string) { setActive(id); if (id === 'console') setConsoleOpen(true); document.getElementById(id)?.focus() }
  const visiblePorts = ports.filter(p => [p.path, p.friendlyName, p.manufacturer, categoryLabel(p), ...(p.sources?.map(source => discoverySourceLabels[source]) ?? [])].some(v => v?.toLowerCase().includes(deviceSearch.toLowerCase())))
  const visibleUsb = usbDevices.filter(device => [usbName(device), device.manufacturer, device.vendorId, device.productId, usbClassification(device), ...device.serialPorts].some(value => value?.toLowerCase().includes(deviceSearch.toLowerCase())))
  return <div className="shell">
    <aside className={collapsed ? 'sidebar collapsed' : 'sidebar'}><div className="brand"><span className="brand-icon"><Activity size={19}/></span>{!collapsed && <span>PortScope<small>DEVICE WORKSPACE</small></span>}<button className="icon sidebar-toggle" aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'} onClick={() => setCollapsed(!collapsed)}>{collapsed ? <ChevronRight size={16}/> : <ChevronLeft size={16}/>}</button></div>
      <nav aria-label="Workspace">{[['workspace', 'Device workspace', Cpu], ['physical', 'Physical devices', Cable], ['usb', 'USB devices', Usb], ['inspector', 'Virtual simulator', Activity], ['console', 'Session logs', Terminal], ...(firmware.snapshot?.enabled ? [['firmware', 'Firmware updates', Cpu]] : []), ['settings', 'Settings', Cpu]].map(([id, label, Icon]) => { const key = id as string, name = label as string, Glyph = Icon as typeof Cpu; return <button key={key} className={'nav ' + (active === key ? 'active' : '')} aria-current={active === key ? 'page' : undefined} aria-label={name} onClick={() => { if (key === 'inspector') setSelected('simulator'); navigate(key) }} title={name}><Glyph size={17}/>{!collapsed && name}{key === 'physical' && <span className="nav-count" aria-label={`${ports.length} discovered physical ports`}>{ports.length}</span>}{key === 'usb' && <span className="nav-count" aria-label={`${usbDevices.length} discovered USB devices`}>{usbDevices.length}</span>}</button> })}</nav><div className="sidebar-bottom">{!collapsed && ('LOCAL WORKSPACE · v' + applicationVersion)}</div></aside>
    <div className="main-column"><header className="toolbar"><div><span className="breadcrumb">WORKSPACE / </span><strong>{({workspace:'Device workspace', physical:'Physical devices', usb:'USB devices', inspector: isExternal ? 'External Python emulator' : 'Virtual simulator', console:'Session logs',firmware:'Firmware updates',settings:'Settings'} as Record<string,string>)[active]}</strong></div><div className="toolbar-actions"><span className="connection"><i className={online ? 'dot live' : 'dot'}/> Simulator: {status}</span>{(isExternal || externalOnline) && <span className="connection emulator-connection"><i className={externalOnline ? 'dot live' : 'dot'}/> Python TCP: {emulatorStateLabels[emulator.snapshot.state]}</span>}<button className="button" id="refresh" onClick={refresh} disabled={loading || !desktop}><RefreshCw size={14}/>{loading ? 'Discovering…' : 'Refresh devices'}</button><button className="icon" aria-label="Toggle theme" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>{theme === 'dark' ? <Sun size={17}/> : <Moon size={17}/>}</button></div></header>
    <main id="workspace" className={'workspace ' + (active === 'settings' ? 'settings-active' : active === 'firmware' && firmware.snapshot?.enabled ? 'firmware-active' : '')} tabIndex={-1}>{active === 'settings' && <UpdateSettings api={window.portScope?.updates}/>}{active === 'firmware' && <FirmwareUpdates firmware={firmware} emulator={emulator.snapshot} showEmulator={() => { setSelected('external-emulator'); navigate('inspector') }}/>}<div className="page-heading"><div><div className="eyebrow">PORTSCOPE / WORKSPACE</div><h1>Device workspace</h1><p>Inspect available ports and work with the simulator.</p></div><span id="mode" className="pill">{desktop ? 'Electron · Simulator' : 'Browser · Simulator'}</span></div>
    <div className="panels"><section className="explorer panel" aria-label="Device explorer"><div className="panel-header"><div><h2>Device explorer</h2><p>Discovery &amp; virtual devices</p></div><div className="explorer-counts"><span>{ports.length} serial</span><span>{usbDevices.length} USB</span></div></div><div className="explorer-content"><label className="search device-search"><Search size={14}/><input aria-label="Search devices" value={deviceSearch} onChange={e => setDeviceSearch(e.target.value)} placeholder="Search devices"/></label><div className="section-label" id="physical" tabIndex={-1}>SERIAL PORTS <span>{ports.length}</span></div><p id="discovery-status" className="discovery" role="status">{discovery}</p><p className="monitor-status">{monitoring === 'native' ? 'Automatic · device notifications' : monitoring === 'polling' ? 'Automatic · periodic checks' : 'Read-only discovery'}</p><p className="last-refresh">Last successful refresh: {lastRefresh}</p>{discoveryWarnings.length > 0 && <div className="discovery-warning" role="status"><strong>Partial discovery. Some devices may be missing.</strong><ul>{discoveryWarnings.map(warning => <li key={warning}>{warning}</li>)}</ul><span>Previous observations are retained when their provider is unavailable. Retry using Refresh devices.</span></div>}{visiblePorts.map(p => <button key={portKey(p)} data-port-path={p.path} className={'device ' + (selected === portKey(p) ? 'selected' : '')} aria-pressed={selected === portKey(p)} onClick={() => selectPort(p)}><span className="device-icon"><PhysicalDeviceIcon port={p}/></span><span className="device-text"><strong>{p.friendlyName || p.path}</strong><small>{p.path} · {stalePaths.includes(p.path) ? 'Last observed' : 'Discovered'} · {categoryLabel(p)}</small></span></button>)}<div className="section-label virtual-label" id="usb" tabIndex={-1}>USB DEVICES <span>{usbDevices.length}</span></div><p id="usb-discovery-status" className="discovery" role="status">{!desktop ? 'USB discovery unavailable in browser Simulator preview.' : !usbSnapshot ? window.portScope?.getDeviceSnapshot ? 'Discovering USB devices...' : 'USB discovery unavailable in this application bridge.' : usbSnapshot.status === 'unsupported' ? 'USB inventory unavailable on this platform.' : usbSnapshot.status === 'error' ? 'USB discovery failed. Previous observations are retained.' : usbSnapshot.status === 'partial' ? 'Partial USB inventory. Some observations could not be revalidated.' : usbDevices.length ? `${usbDevices.length} USB ${usbDevices.length === 1 ? 'device' : 'devices'} found.` : 'No USB devices found.'}</p>{usbSnapshot?.message && <p className="discovery-warning usb-discovery-warning">{usbSnapshot.message}</p>}{visibleUsb.map(device => <button type="button" key={device.deviceKey} data-usb-key={device.deviceKey} className={'device ' + (selected === `usb:${device.deviceKey}` ? 'selected' : '')} aria-pressed={selected === `usb:${device.deviceKey}`} onClick={() => selectUsb(device)}><span className="device-icon"><Usb size={17}/></span><span className="device-text"><strong>{usbName(device)}</strong><small>{usbClassification(device)} · {usbSnapshot?.stale ? 'Last observed' : 'Discovered'}</small><small>{device.interfaces.length} reported functions{device.serialPorts.length ? ` · ${device.serialPorts.join(', ')}` : ''}</small></span></button>)}<div className="section-label virtual-label">BUILT-IN SIMULATOR <span>1</span></div><button className={'device ' + (isSimulator ? 'selected' : '')} onClick={() => setSelected('simulator')}><span className="device-icon sim"><Activity size={17}/></span><span className="device-text"><strong>Field sensor</strong><small>SIM-01 · Simulator</small></span><i className={online ? 'dot live' : 'dot'}/></button><div className="section-label virtual-label">EXTERNAL EMULATOR</div><button type="button" data-device="external-emulator" className={'device ' + (isExternal ? 'selected' : '')} aria-pressed={isExternal} onClick={() => { setSelected('external-emulator'); setActive('inspector') }}><span className="device-icon sim"><Network size={17}/></span><span className="device-text"><strong>Python emulator</strong><small>127.0.0.1 · TCP · {emulator.available ? emulatorStateLabels[emulator.snapshot.state] : 'Desktop only'}</small></span><i className={externalOnline ? 'dot live' : 'dot'}/></button></div></section>
    {isExternal ? <ExternalEmulatorInspector emulator={emulator}/> : isUsb ? <UsbInspector key={selected} device={selectedUsb} stale={stale} previousName={selectedPath}/> : <section className="inspector panel" id="inspector" tabIndex={-1}><div className="panel-header"><div><h2>Device inspector</h2><p>Details and session controls</p></div><span className="pill">{isSimulator ? 'SIMULATOR' : removed ? 'REMOVED' : stale ? 'STALE OBSERVATION' : 'READ ONLY'}</span></div><div className="inspector-body"><div className="device-title"><span className="large-icon">{isSimulator ? <Activity size={23}/> : <PhysicalDeviceIcon port={port}/>}</span><div><h2>{isSimulator ? 'Field sensor' : port?.friendlyName || port?.path || selectedPath}</h2><p>{isSimulator ? 'SIM-01 · Virtual device' : removed ? 'Device removed · historical selection' : `${categoryLabel(port)} · ${stale ? 'Last observed' : 'Discovered'}`}</p></div></div><div className="details">{(isSimulator ? [['Device name','Field sensor'], ['Simulator ID','SIM-01'], ['Connection status',status], ['Transport','Simulation'], ['Firmware',version], ['Supported commands','Read version, Ping'], ['Session duration',sessionStart ? String(Math.floor(elapsed / 60)).padStart(2, '0') + ':' + String(elapsed % 60).padStart(2, '0') : '—']] : removed ? [['Connection status', 'Removed'], ['Last observed port', selectedPath]] : physicalDetails(port)).map(([label, value]) => <div key={label}><span>{label}</span><strong id={label === 'Connection status' ? 'status' : label === 'Firmware' ? 'version' : undefined}>{value}</strong></div>)}</div>{isSimulator ? <div className="actions"><button id="connect" className="primary" disabled={busy} onClick={() => void send(online ? 'disconnect' : 'connect')}>{online ? 'Disconnect' : status === 'Connection lost' ? 'Reconnect' : 'Connect'}</button><button data-action="VERSION" disabled={!online || busy} onClick={() => void send('VERSION')}>Read version</button><button data-action="PING" disabled={!online || busy} onClick={() => void send('PING')}>Ping</button><button data-action="drop" disabled={!online || busy} onClick={() => void send('drop')}>Simulate unplug</button><details className="simulation-settings"><summary>Simulation settings (next connection)</summary><label>Response latency (ms) <input aria-label="Simulation latency" type="number" min="0" max="5000" value={simulation.latencyMs} onChange={e => setSimulation({ ...simulation, latencyMs: Number(e.target.value) })}/></label>{(['fragment','combined','timeout','disconnect','failConnect'] as const).map(key => <label key={key}><input type="checkbox" checked={simulation[key]} onChange={e => setSimulation({ ...simulation, [key]: e.target.checked })}/>{({fragment:'Fragment replies',combined:'Combined replies',timeout:'Request timeout',disconnect:'Unexpected disconnection',failConnect:'Connection failure'} as const)[key]}</label>)}<label>Line ending <select aria-label="Simulator line ending" value={simulation.lineEnding} onChange={e => setSimulation({ ...simulation, lineEnding: e.target.value as SimulationSettings['lineEnding'] })}>{['none','lf','cr','crlf'].map(value => <option key={value}>{value}</option>)}</select></label><button disabled={!desktop || busy} onClick={() => void applySimulation()}>Apply simulation settings</button></details></div> : <>{removed ? <p className="notice removal-notice" role="status">The selected device is no longer discovered. Live metadata has been cleared; its console history is preserved. Select an available device to inspect it.</p> : <><p className="notice">{stale && 'This observation could not be revalidated. '}Discovery only. Physical communication is not available. OS device status does not establish whether a port is free or can be opened.</p><MetadataConflicts port={port}/><details className="physical-configuration"><summary>Serial configuration · communication disabled</summary><SerialConfiguration key={port?.path} ports={ports} path={port?.path ?? ''}/></details></>}</>}</div></section>}</div>
    <section className={"console panel " + (consoleOpen ? "" : "closed")} id="console" tabIndex={-1} style={consoleOpen ? { height: consoleHeight } : undefined}><div className="resize-handle" role="separator" aria-label="Resize console" aria-orientation="horizontal" tabIndex={0} onKeyDown={e => { if (e.key === "ArrowUp") setConsoleHeight(h => Math.min(h + 20, 500)); if (e.key === "ArrowDown") setConsoleHeight(h => Math.max(h - 20, 130)) }} onPointerDown={e => { const start = e.clientY, height = consoleHeight, handle = e.currentTarget; handle.setPointerCapture(e.pointerId); handle.onpointermove = event => setConsoleHeight(Math.max(130, Math.min(500, height + start - event.clientY))); handle.onpointerup = () => { handle.onpointermove = null } }}/><div className="panel-header console-head"><div className="console-title"><button className="icon" aria-label={consoleOpen ? "Collapse console" : "Expand console"} aria-expanded={consoleOpen} onClick={() => setConsoleOpen(!consoleOpen)}><Terminal size={17}/></button><div><h2>Session console</h2><p>Local hardware, simulator and Python TCP activity</p></div></div><div className="console-actions"><label className="search"><Search size={14}/><input aria-label="Search logs" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search logs"/></label><select aria-label="Filter logs" value={filter} onChange={e => setFilter(e.target.value)}><option value="all">All events</option><option value="hardware">Hardware</option><option value="info">Information</option><option value="transmitted">Transmitted</option><option value="received">Received</option><option value="error">Error</option></select><label className="autoscroll"><input type="checkbox" checked={autoScroll} onChange={e => setAutoScroll(e.target.checked)}/> Auto-scroll</label><button className="icon" title="Copy logs" aria-label="Copy logs" onClick={() => void copy()}><Clipboard size={15}/></button><button className="icon" id="clear" title="Clear logs" aria-label="Clear logs" onClick={() => { setLogs([]); setPausedLogs([]) }}><Trash2 size={15}/></button></div></div><div className="copy-status" role="status">{copyStatus}</div><div id="log" className="log" role="log" hidden={!consoleOpen}>{filtered.length ? filtered.map(e => <div className="log-line" key={e.id}><time>{e.time}</time><span className={'category '+e.category}>{e.category.toUpperCase()}</span><span>{display(e)}</span></div>) : <div className="empty">{logs.length ? 'No events match your filters.' : isExternal ? 'No session events yet. Start the Python emulator and connect to begin.' : 'No session events yet. Connect to SIM-01 to begin.'}</div>}<div ref={logEnd}/></div><div className="terminal-input"><label>Display <select aria-label="Display format" value={format} onChange={e => setFormat(e.target.value as 'ascii' | 'hex')}><option value="ascii">ASCII</option><option value="hex">HEX</option></select></label><button onClick={() => { if (!paused) setPausedLogs(logs); setPaused(!paused) }}>{paused ? 'Resume display' : 'Pause display'}</button><span title={isExternal ? 'TCP wire bytes including line endings and quick actions' : 'Simulator terminal payload bytes'}>TX {terminalCounts.tx} B · RX {terminalCounts.rx} B</span><input aria-label={isExternal ? 'Emulator command' : 'Simulator command'} placeholder={isExternal ? 'Python emulator command' : 'Simulator command'} maxLength={512} value={terminalCommand} disabled={!terminalReady} onChange={e => setTerminalCommand(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void sendCommand() } else if (e.key === 'ArrowUp' && terminalHistory.length) { e.preventDefault(); const index = Math.max(0, terminalHistoryIndex - 1); setTerminalHistoryIndex(index); setTerminalCommand(terminalHistory[index]) } else if (e.key === 'ArrowDown') { e.preventDefault(); const index = Math.min(terminalHistory.length, terminalHistoryIndex + 1); setTerminalHistoryIndex(index); setTerminalCommand(terminalHistory[index] ?? '') } }}/><button aria-label="Send command" disabled={!terminalReady || !terminalCommand.trim()} onClick={() => void sendCommand()}>Send</button></div></section></main>
    <footer className="statusbar"><span><i className={(isSimulator && online || isExternal && externalOnline) ? 'dot live' : 'dot'}/> {isExternal ? emulator.snapshot.info?.id || 'Python emulator' : isSimulator ? 'SIM-01' : isUsb ? selectedUsb ? usbName(selectedUsb) : selectedPath : port?.path || selectedPath}</span><span>{isExternal ? emulatorStateLabels[emulator.snapshot.state] : isSimulator ? status : removed ? 'Removed' : stale ? 'Last observed · read only' : 'Discovered · read only'}</span><span>{ports.length} serial ports</span><span>{!desktop || usbSnapshot?.status === 'unsupported' ? 'USB unavailable' : !usbSnapshot ? 'USB inventory pending' : `${usbDevices.length} USB ${usbDevices.length === 1 ? 'device' : 'devices'}`}</span><span>{isExternal ? 'Localhost TCP' : isSimulator ? 'Simulation' : removed ? 'No live device' : isUsb ? 'USB · read only' : `${transportLabel(port)} · read only`}</span><span className="status-right">v{applicationVersion}</span></footer></div></div>
}
