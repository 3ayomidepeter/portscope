import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import App from './App'
import type { DeviceSnapshot, DiscoveryResult } from '../../shared/contracts'
import type { UsbDevice } from '../../shared/contracts/usb'
import type { ExternalEmulatorAPI, ExternalEmulatorSnapshot } from '../../shared/contracts/emulator'

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  const found = document.querySelector<T>(selector)
  expect(found, selector).not.toBeNull()
  return found!
}
async function clickSettled(selector: string) { await act(async () => { fireEvent.click(element(selector)) }) }
function installEmulator() {
  installMonitor()
  let snapshot: ExternalEmulatorSnapshot = { revision: 0, state: 'disconnected', port: 8765, version: '—', txBytes: 0, rxBytes: 0 }
  let listener!: (value: ExternalEmulatorSnapshot) => void
  const next = (patch: Partial<ExternalEmulatorSnapshot>) => snapshot = { ...snapshot, ...patch, revision: snapshot.revision + 1 }
  const unsubscribe = vi.fn(), order: string[] = []
  const status = vi.fn().mockImplementation(async () => { order.push('status'); return snapshot })
  const connect = vi.fn().mockImplementation(async ({ port }: { port: number }) => next({ state: 'connected', port, connectedAt: new Date().toISOString(), version: '—', info: undefined, error: undefined, txBytes: 0, rxBytes: 0 }))
  const disconnect = vi.fn().mockImplementation(async () => next({ state: 'disconnected', connectedAt: undefined, version: '—', info: undefined }))
  const command = vi.fn().mockImplementation(async (input: string) => {
    const info = { name: 'Observed Python name', id: 'REMOTE-42', firmware: '1.0.0', hardware: '2.0', state: 'READY' }
    const reply = input === 'PING' ? 'PONG' : input === 'VERSION' ? 'FW 1.0.0' : input === 'INFO' ? JSON.stringify(info) : input.startsWith('ECHO ') ? input.slice(5) : 'READY'
    return { reply, snapshot: next({ txBytes: snapshot.txBytes + new TextEncoder().encode(input + '\n').length, rxBytes: snapshot.rxBytes + new TextEncoder().encode(reply + '\n').length, ...(input === 'VERSION' ? { version: '1.0.0' } : {}), ...(input === 'INFO' ? { info } : {}) }) }
  })
  const api: ExternalEmulatorAPI = { connect, disconnect, command, status, onState: receive => { order.push('subscribe'); listener = receive; return unsubscribe } }
  window.portScope!.externalEmulator = api
  return { api, connect, disconnect, command, status, next, unsubscribe, order, snapshot: () => snapshot, emit: (patch: Partial<ExternalEmulatorSnapshot>) => act(() => listener(next(patch))), deliver: (value: ExternalEmulatorSnapshot) => act(() => listener(value)) }
}
async function renderWorkspace() {
  let view!: ReturnType<typeof render>
  await act(async () => { view = render(<App />) })
  return view
}
const deviceExplorer = () => within(screen.getByLabelText('Device explorer'))
async function renderEmulator() {
  const view = await renderWorkspace()
  fireEvent.click(element('[data-device="external-emulator"]'))
  return view
}

const windowsDevices: DiscoveryResult = {
  ports: [
    { path: 'COM3', friendlyName: 'Intel Active Management Technology SOL (COM3)', category: 'management', transport: 'serial', sources: ['serialport', 'win32-serialport'], status: 'OK' },
    { path: 'COM13', friendlyName: 'SAMSUNG Mobile USB Modem', manufacturer: 'SAMSUNG', category: 'usb-modem', transport: 'usb', sources: ['win32-serialport', 'win32-potsmodem'], status: 'OK', vendorId: '04E8', productId: '6860' }
  ],
  providers: [{ source: 'serialport', status: 'ok' }, { source: 'win32-serialport', status: 'ok' }, { source: 'win32-potsmodem', status: 'ok' }],
  completedAt: '2026-12-20T12:00:00.000Z', partial: false
}

const monitoredDevices: DeviceSnapshot = {
  ...windowsDevices,
  revision: 1, monitoring: 'native', stalePaths: [],
  ports: windowsDevices.ports.map((port, index) => ({ ...port, deviceKey: `device-${index}` })),
  events: [{ id: 1, type: 'detected', path: 'COM3', time: windowsDevices.completedAt }, { id: 2, type: 'detected', path: 'COM13', time: windowsDevices.completedAt }]
}
function installMonitor(snapshot: DeviceSnapshot = monitoredDevices) {
  let receive!: (snapshot: DeviceSnapshot) => void
  const unsubscribe = vi.fn(), listPorts = vi.fn(), discoverPorts = vi.fn().mockResolvedValue(snapshot)
  const getDeviceSnapshot = vi.fn().mockResolvedValue(snapshot)
  window.portScope = {
    send: vi.fn().mockResolvedValue({ status: 'Connected', version: '—', reply: 'ready' }), command: vi.fn(), listPorts, discoverPorts,
    getDeviceSnapshot,
    onDevicesChanged: listener => { receive = listener; return unsubscribe }
  }
  return { emit: (next: DeviceSnapshot) => act(() => receive(next)), unsubscribe, listPorts, discoverPorts, getDeviceSnapshot }
}

beforeEach(() => { localStorage.clear(); delete window.portScope })
afterEach(() => { cleanup(); vi.restoreAllMocks() })
describe('external Python emulator workspace', () => {
  it('labels browser preview as unavailable without inventing a TCP device or enabling commands', async () => {
    await renderEmulator()
    expect(element('#emulator-connect').hasAttribute('disabled')).toBe(true)
    expect(element<HTMLInputElement>('[aria-label="Emulator command"]').disabled).toBe(true)
    expect(element('[aria-label="External emulator inspector"]').textContent).toContain('unavailable in browser preview')
    expect(element('#emulator-version').textContent).toBe('—')
    expect(element('[aria-label="External emulator inspector"]').textContent).not.toContain('EMU-001')
  })

  it('requires an explicit connection and validates the local port without exposing a host setting', async () => {
    const emulator = installEmulator()
    await renderEmulator()
    expect(emulator.connect).not.toHaveBeenCalled()
    expect(emulator.command).not.toHaveBeenCalled()
    const port = element<HTMLInputElement>('[aria-label="Emulator port"]')
    for (const invalid of ['', '0', '-1', '1.5', '65536', 'abc']) {
      fireEvent.change(port, { target: { value: invalid } })
      expect(element('#emulator-connect').hasAttribute('disabled')).toBe(true)
      expect(port.getAttribute('aria-invalid')).toBe('true')
    }
    fireEvent.change(port, { target: { value: '43210' } })
    await clickSettled('#emulator-connect')
    expect(emulator.connect).toHaveBeenCalledExactlyOnceWith({ port: 43210, timeoutMs: 2000 })
    expect(element('#emulator-status').textContent).toBe('Connected')
    expect(element('[aria-label="External emulator inspector"]').textContent).toContain('127.0.0.1:43210')
    expect(element<HTMLInputElement>('[aria-label="Emulator command"]').disabled).toBe(false)
    expect(emulator.command).not.toHaveBeenCalled()
  })

  it('renders actual bridge responses and metadata, with main-owned wire byte counters and retained HEX switching', async () => {
    const emulator = installEmulator()
    await renderEmulator(); await clickSettled('#emulator-connect')
    await clickSettled('[data-emulator-action="PING"]')
    expect(emulator.command).toHaveBeenLastCalledWith('PING')
    expect(element('#log').textContent).toContain('Python TCP · PONG')
    expect(element('.terminal-input').textContent).toContain('TX 5 B · RX 5 B')
    await clickSettled('[data-emulator-action="VERSION"]')
    expect(element('#emulator-version').textContent).toBe('1.0.0')
    expect(element('#log').textContent).toContain('Python TCP · FW 1.0.0')
    await clickSettled('[data-emulator-action="INFO"]')
    const inspector = element('[aria-label="External emulator inspector"]')
    expect(inspector.textContent).toContain('Observed Python name')
    expect(inspector.textContent).toContain('REMOTE-42')
    expect(inspector.textContent).toContain('2.0')
    expect(inspector.textContent).not.toContain('EMU-001')
    fireEvent.change(screen.getByLabelText('Display format'), { target: { value: 'hex' } })
    expect(element('#log').textContent).toContain('Python TCP · 50 4F 4E 47')
    fireEvent.change(screen.getByLabelText('Display format'), { target: { value: 'ascii' } })
    expect(element('#log').textContent).toContain('Python TCP · PONG')
    emulator.emit({ txBytes: 1234, rxBytes: 5678 })
    expect(element('.terminal-input').textContent).toContain('TX 1234 B · RX 5678 B')
  })

  it('routes selected terminal commands and keeps simulator history and connection independent', async () => {
    const emulator = installEmulator()
    await act(async () => { render(<App />) })
    await clickSettled('#connect')
    const simulatorCommand = window.portScope!.command as ReturnType<typeof vi.fn>
    simulatorCommand.mockResolvedValue({ reply: 'Built-in response', status: 'Connected', version: '—' })
    fireEvent.change(screen.getByLabelText('Simulator command'), { target: { value: 'STATUS' } })
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Simulator command'), { key: 'Enter' }) })
    fireEvent.click(element('[data-device="external-emulator"]'))
    await clickSettled('#emulator-connect')
    fireEvent.change(screen.getByLabelText('Emulator command'), { target: { value: 'ECHO unique-from-process  ' } })
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Emulator command'), { key: 'Enter' }) })
    expect(emulator.command).toHaveBeenCalledExactlyOnceWith('ECHO unique-from-process  ')
    expect(simulatorCommand).toHaveBeenCalledExactlyOnceWith('STATUS')
    expect(element('#log').textContent).toContain('Python TCP · unique-from-process')
    fireEvent.keyDown(screen.getByLabelText('Emulator command'), { key: 'ArrowUp' })
    expect(element<HTMLInputElement>('[aria-label="Emulator command"]').value).toBe('ECHO unique-from-process  ')
    fireEvent.keyDown(screen.getByLabelText('Emulator command'), { key: 'ArrowDown' })
    expect(element<HTMLInputElement>('[aria-label="Emulator command"]').value).toBe('')
    fireEvent.click(screen.getByLabelText('Virtual simulator'))
    expect(element('#status').textContent).toBe('Connected')
    fireEvent.keyDown(screen.getByLabelText('Simulator command'), { key: 'ArrowUp' })
    expect(element<HTMLInputElement>('[aria-label="Simulator command"]').value).toBe('STATUS')
  })

  it('prevents overlapping requests and permits explicit cancellation without displaying a late reply', async () => {
    const emulator = installEmulator()
    let finish!: (response: { reply: string; snapshot: ExternalEmulatorSnapshot }) => void
    emulator.command.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await renderEmulator(); await clickSettled('#emulator-connect')
    fireEvent.click(element('[data-emulator-action="PING"]'))
    fireEvent.click(element('[data-emulator-action="PING"]'))
    expect(emulator.command).toHaveBeenCalledOnce()
    expect(element<HTMLInputElement>('[aria-label="Emulator command"]').disabled).toBe(true)
    expect(element('#emulator-connect').hasAttribute('disabled')).toBe(false)
    await clickSettled('#emulator-connect')
    expect(emulator.disconnect).toHaveBeenCalledOnce()
    expect(element('#emulator-status').textContent).toBe('Disconnected')
    await act(async () => finish({ reply: 'LATE OLD SESSION', snapshot: { ...emulator.snapshot(), state: 'connected' } }))
    expect(element('#log').textContent).not.toContain('LATE OLD SESSION')
    expect(element('#emulator-status').textContent).toBe('Disconnected')
  })

  it('shows connection loss and supports explicit recovery while retaining simulator and hardware state', async () => {
    const emulator = installEmulator()
    await act(async () => { render(<App />) }); await clickSettled('#connect')
    fireEvent.click(element('[data-device="external-emulator"]')); await clickSettled('#emulator-connect')
    await clickSettled('[data-emulator-action="INFO"]')
    emulator.emit({ state: 'lost', error: 'Python process stopped', info: undefined, version: '—', connectedAt: undefined })
    expect(element('#emulator-status').textContent).toBe('Connection lost')
    expect(element('#emulator-connect').textContent).toBe('Reconnect')
    expect(element<HTMLInputElement>('[aria-label="Emulator command"]').disabled).toBe(true)
    expect(element('[aria-label="External emulator inspector"]').textContent).not.toContain('Observed Python name')
    expect(element('#log').textContent).toContain('Python TCP · Python process stopped')
    expect(screen.getByText('Simulator: Connected')).toBeTruthy()
    expect(element('[data-port-path="COM13"]')).toBeTruthy()
    expect(emulator.connect).toHaveBeenCalledOnce()
    await clickSettled('#emulator-connect')
    expect(emulator.connect).toHaveBeenCalledTimes(2)
    expect(element('#emulator-status').textContent).toBe('Connected')
    expect(element('.terminal-input').textContent).toContain('TX 0 B · RX 0 B')
    expect(emulator.command).toHaveBeenCalledExactlyOnceWith('INFO')
  })

  it('subscribes before status retrieval, ignores stale snapshots and cleans up the listener and duration timer', async () => {
    vi.useFakeTimers()
    try {
      const emulator = installEmulator()
      let initial!: (value: ExternalEmulatorSnapshot) => void
      emulator.status.mockImplementationOnce(() => new Promise(resolve => { initial = resolve }))
      const view = await renderEmulator()
      emulator.emit({ state: 'connected', connectedAt: new Date().toISOString(), port: 41234 })
      await act(async () => initial({ revision: 0, state: 'disconnected', port: 8765, version: '—', txBytes: 0, rxBytes: 0 }))
      expect(emulator.order[0]).toBe('subscribe')
      expect(element('#emulator-status').textContent).toBe('Connected')
      expect(element('[aria-label="External emulator inspector"]').textContent).toContain('127.0.0.1:41234')
      act(() => vi.advanceTimersByTime(3000))
      expect(element('[aria-label="External emulator inspector"]').textContent).toContain('00:03')
      expect(vi.getTimerCount()).toBe(1)
      view.unmount()
      expect(emulator.unsubscribe).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
      emulator.emit({ state: 'lost', error: 'Late event' })
      expect(document.querySelector('#emulator-status')).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('displays refused connections and request errors without resending and recovers on explicit retry', async () => {
    const emulator = installEmulator()
    emulator.connect.mockRejectedValueOnce(new Error('Connection refused at 127.0.0.1'))
    await renderEmulator(); await clickSettled('#emulator-connect')
    expect(element('[role="alert"]').textContent).toContain('Connection refused')
    expect(element('#emulator-status').textContent).toBe('Disconnected')
    expect(emulator.connect).toHaveBeenCalledOnce()
    await clickSettled('#emulator-connect')
    emulator.command.mockRejectedValueOnce(new Error('Request timed out; reconnect required'))
    await clickSettled('[data-emulator-action="PING"]')
    expect(element('[role="alert"]').textContent).toContain('Request timed out')
    expect(emulator.command).toHaveBeenCalledExactlyOnceWith('PING')
    expect(element('#log').textContent).toContain('Python TCP · Request timed out')
  })
})

describe('workspace', () => {
  it('persists the theme and restores it after remounting', () => {
    const view = render(<App />)
    fireEvent.click(screen.getByLabelText('Toggle theme'))
    expect(localStorage.getItem('portscope-theme')).toBe('light')
    view.unmount(); render(<App />)
    expect(document.documentElement.dataset.theme).toBe('light')
  })
  it('selects physical devices and keeps their details read only', async () => {
    window.portScope = { send: vi.fn(), command: vi.fn(), listPorts: vi.fn().mockResolvedValue([{ path: 'COM9', manufacturer: '<Maker>' }]) }
    await renderWorkspace()
    fireEvent.click(deviceExplorer().getByRole('button', { name: /COM9.*Discovered/ }))
    expect(screen.getByText('<Maker>')).toBeTruthy()
    expect(screen.getByText(/Physical communication is not available/)).toBeTruthy()
  })
  it('filters and clears simulator events', async () => {
    render(<App />); fireEvent.click(screen.getByText('Connect'))
    await screen.findByText('Disconnect'); fireEvent.click(screen.getByText('Ping'))
    await screen.findByText(/PING → PONG/)
    fireEvent.change(screen.getByLabelText('Search logs'), { target: { value: 'missing' } })
    expect(screen.getByText('No events match your filters.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Search logs'), { target: { value: '' } })
    fireEvent.click(screen.getByLabelText('Clear logs'))
    await waitFor(() => expect(screen.getByText(/No session events yet/)).toBeTruthy())
  })
  it('persists sidebar collapse and updates navigation', () => {
    const view = render(<App />)
    fireEvent.click(screen.getByLabelText('Collapse navigation'))
    expect(localStorage.getItem('portscope-sidebar')).toBe('collapsed')
    fireEvent.click(screen.getByLabelText('Session logs'))
    expect(screen.getByLabelText('Session logs').getAttribute('aria-current')).toBe('page')
    view.unmount(); render(<App />)
    expect(screen.getByLabelText('Expand navigation')).toBeTruthy()
  })
  it('shows loading, failure and retry recovery on discovery', async () => {
    let finish!: (value: { path: string }[]) => void
    const listPorts = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockRejectedValueOnce(new Error()).mockResolvedValueOnce([])
    window.portScope = { send: vi.fn(), command: vi.fn(), listPorts }
    render(<App />)
    expect(screen.getByText('Discovering serial ports…')).toBeTruthy()
    finish([{ path: 'COM7' }])
    await screen.findByText('1 serial port found.')
    fireEvent.click(screen.getByText('Refresh devices'))
    await screen.findByText(/Previous results are stale/)
    fireEvent.click(screen.getByText('Refresh devices'))
    await screen.findByText('No serial ports found (0).')
  })
  it('does not show a physical device as connected when simulator is online', async () => {
    const listPorts = vi.fn().mockResolvedValue([{ path: 'COM5' }])
    window.portScope = { listPorts, command: vi.fn(), send: vi.fn().mockResolvedValue({ status: 'Connected', version: '—', reply: 'ready' }) }
    await renderWorkspace()
    fireEvent.click(screen.getByText('Connect'))
    await screen.findByText('Disconnect')
    fireEvent.click(deviceExplorer().getByRole('button', { name: /COM5.*Discovered/ }))
    expect(screen.getByText('Not connected')).toBeTruthy()
    expect(screen.getByText('Discovered · read only')).toBeTruthy()
  })
  it('collapses and expands console while preserving events', async () => {
    render(<App />)
    fireEvent.click(screen.getByText('Connect'))
    await screen.findByText('Disconnect')
    fireEvent.click(screen.getByLabelText('Collapse console'))
    expect(screen.getByLabelText('Expand console').getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(screen.getByLabelText('Expand console'))
    expect(screen.getByText(/connect →/)).toBeTruthy()
  })
  it('sends simulator commands and recalls command history', async () => {
    render(<App />); fireEvent.click(screen.getByText('Connect')); await screen.findByText('Disconnect')
    const input = screen.getByLabelText('Simulator command')
    fireEvent.change(input, { target: { value: 'STATUS' } }); fireEvent.keyDown(input, { key: 'Enter' })
    await screen.findByText('SIM-01 Connected')
    expect(screen.getByText(/TX 6 B · RX/)).toBeTruthy()
    fireEvent.keyDown(input, { key: 'ArrowUp' }); expect((input as HTMLInputElement).value).toBe('STATUS')
  })
  it('formats new terminal traffic as hex and tracks payload byte counts', async () => {
    render(<App />); fireEvent.click(screen.getByText('Connect')); await screen.findByText('Disconnect')
    fireEvent.change(screen.getByLabelText('Display format'), { target: { value: 'hex' } })
    fireEvent.change(screen.getByLabelText('Simulator command'), { target: { value: 'PING' } })
    fireEvent.click(screen.getByText('Send'))
    await screen.findByText('50 4F 4E 47')
    expect(screen.getByText('50 49 4E 47')).toBeTruthy()
    expect(screen.getByText('TX 4 B · RX 4 B')).toBeTruthy()
  })
  it('switches retained simulator traffic between ASCII and hex', async () => {
    render(<App />); fireEvent.click(screen.getByText('Connect')); await screen.findByText('Disconnect')
    fireEvent.change(screen.getByLabelText('Simulator command'), { target: { value: 'PING' } }); fireEvent.click(screen.getByText('Send'))
    await screen.findByText('PONG')
    fireEvent.change(screen.getByLabelText('Display format'), { target: { value: 'hex' } }); expect(screen.getByText('50 4F 4E 47')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Display format'), { target: { value: 'ascii' } }); expect(screen.getByText('PONG')).toBeTruthy()
  })
  it('reflects an idle transport loss and unsubscribes on unmount', async () => {
    let notify!: (state: import('../../shared/contracts/transport').ConnectionState) => void
    const unsubscribe = vi.fn()
    window.portScope = { listPorts: vi.fn().mockResolvedValue([]), command: vi.fn(), send: vi.fn().mockResolvedValue({ status: 'Connected', version: '—', reply: 'ready' }), onSimulatorState: listener => { notify = listener; return unsubscribe } }
    const view = render(<App />); fireEvent.click(screen.getByText('Connect')); await screen.findByText('Disconnect')
    act(() => notify('lost')); expect(screen.getByText('Reconnect')).toBeTruthy()
    view.unmount(); expect(unsubscribe).toHaveBeenCalledOnce()
  })
  it('displays the merged Windows devices, classifications and discovery evidence without claiming a connection', async () => {
    const discoverPorts = vi.fn().mockResolvedValue(windowsDevices), listPorts = vi.fn()
    window.portScope = { send: vi.fn(), command: vi.fn(), listPorts, discoverPorts }
    await renderWorkspace()
    await screen.findByText('2 serial ports found.')
    expect(discoverPorts).toHaveBeenCalledOnce()
    expect(listPorts).not.toHaveBeenCalled()
    expect(deviceExplorer().getAllByRole('button', { name: /COM3.*Discovered.*Management interface/ })).toHaveLength(1)
    const modem = deviceExplorer().getAllByRole('button', { name: /COM13.*Discovered.*USB modem/ })
    expect(modem).toHaveLength(1)
    fireEvent.click(modem[0])
    expect(screen.getByText('Not connected')).toBeTruthy()
    expect(screen.getByText('OS device status')).toBeTruthy()
    expect(screen.getByText('OK')).toBeTruthy()
    expect(screen.getByText('04E8')).toBeTruthy()
    expect(screen.getByText('6860')).toBeTruthy()
    expect(screen.getByText('CIM serial, CIM modem')).toBeTruthy()
    expect(screen.getByText(/OS device status does not establish whether a port is free/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull()
    fireEvent.change(screen.getByLabelText('Search devices'), { target: { value: 'USB modem' } })
    expect(deviceExplorer().queryByRole('button', { name: /COM3.*Discovered/ })).toBeNull()
    expect(deviceExplorer().getByRole('button', { name: /COM13.*Discovered/ })).toBeTruthy()
  })
  it('shows conflicting metadata with its sources while preserving the selected provider value', async () => {
    const report: DiscoveryResult = { ...windowsDevices, ports: [{ ...windowsDevices.ports[1], conflicts: [{ field: 'manufacturer', values: [{ source: 'win32-serialport', value: 'SAMSUNG' }, { source: 'win32-potsmodem', value: 'Other OS label' }] }] }] }
    window.portScope = { send: vi.fn(), command: vi.fn(), listPorts: vi.fn(), discoverPorts: vi.fn().mockResolvedValue(report) }
    await renderWorkspace()
    fireEvent.click(deviceExplorer().getByRole('button', { name: /COM13.*Discovered/ }))
    const summary = screen.getByText('Conflicting discovery metadata (1)')
    fireEvent.click(summary)
    expect(summary.closest('details')?.open).toBe(true)
    expect(screen.getByText('SAMSUNG')).toBeTruthy()
    expect(screen.getByText('CIM modem: Other OS label')).toBeTruthy()
  })
  it('retains partial discoveries, explains provider timeouts and clears warnings on explicit retry', async () => {
    const partial: DiscoveryResult = { ...windowsDevices, ports: [windowsDevices.ports[0]], providers: [{ source: 'serialport', status: 'ok' }, { source: 'win32-serialport', status: 'error', message: 'CIM query failed' }, { source: 'win32-potsmodem', status: 'timeout' }], partial: true }
    const discoverPorts = vi.fn().mockResolvedValueOnce(partial).mockResolvedValueOnce(windowsDevices)
    window.portScope = { send: vi.fn(), command: vi.fn(), listPorts: vi.fn(), discoverPorts }
    await renderWorkspace()
    await screen.findByText('1 serial port found.')
    expect(screen.getByText('Partial discovery. Some devices may be missing.')).toBeTruthy()
    expect(screen.getByText('CIM modem: discovery timed out.')).toBeTruthy()
    expect(screen.getByText(/CIM query failed/)).toBeTruthy()
    expect(deviceExplorer().getByRole('button', { name: /COM3.*Discovered/ })).toBeTruthy()
    fireEvent.click(screen.getByText('Refresh devices'))
    await screen.findByText('2 serial ports found.')
    expect(screen.queryByText(/Partial discovery/)).toBeNull()
    expect(discoverPorts).toHaveBeenCalledTimes(2)
  })
  it('removes absent devices after refresh and clears live metadata without switching selection', async () => {
    const discoverPorts = vi.fn().mockResolvedValueOnce(windowsDevices).mockResolvedValueOnce({ ...windowsDevices, ports: [windowsDevices.ports[0]] })
    window.portScope = { send: vi.fn(), command: vi.fn(), listPorts: vi.fn(), discoverPorts }
    await renderWorkspace()
    fireEvent.click(deviceExplorer().getByRole('button', { name: /COM13.*Discovered/ }))
    expect(screen.getByText('USB · serial interface')).toBeTruthy()
    fireEvent.click(screen.getByText('Refresh devices'))
    await screen.findByText('1 serial port found.')
    expect(deviceExplorer().queryByRole('button', { name: /COM13.*Discovered/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull()
    expect(screen.getByText(/Live metadata has been cleared/)).toBeTruthy()
    expect(screen.queryByText('04E8')).toBeNull()
    fireEvent.click(deviceExplorer().getByRole('button', { name: /Field sensor/ }))
    expect(screen.getByRole('button', { name: 'Connect' })).toBeTruthy()
  })
  it('shows unknown metadata honestly and renders device strings as text', async () => {
    const report: DiscoveryResult = { ...windowsDevices, ports: [{ path: 'COM8', friendlyName: '<img src=x onerror=alert(1)>', manufacturer: '<script>bad()</script>', category: 'unknown', transport: 'unknown', sources: ['win32-serialport'] }] }
    window.portScope = { send: vi.fn(), command: vi.fn(), listPorts: vi.fn(), discoverPorts: vi.fn().mockResolvedValue(report) }
    const view = await renderWorkspace()
    fireEvent.click(deviceExplorer().getByRole('button', { name: /COM8.*Discovered.*Unknown device/ }))
    expect(screen.getByText('Not reported')).toBeTruthy()
    expect(screen.getByText('<script>bad()</script>')).toBeTruthy()
    expect(screen.queryByText('Vendor ID')).toBeNull()
    expect(screen.queryByText('Product ID')).toBeNull()
    expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.querySelector('script')).toBeNull()
    expect(screen.getByText('Not connected')).toBeTruthy()
  })
})

describe('automatic hardware monitoring', () => {
  it('subscribes before loading the snapshot and ignores an older initial response', async () => {
    const monitor = installMonitor()
    let resolveInitial!: (value: DeviceSnapshot) => void
    monitor.getDeviceSnapshot.mockImplementationOnce(() => new Promise(resolve => { resolveInitial = resolve }))
    render(<App />)
    monitor.emit(monitoredDevices)
    await screen.findByText('2 serial ports found.')
    await act(async () => resolveInitial({ ...monitoredDevices, revision: 0, ports: [], events: [], completedAt: '' }))
    expect(deviceExplorer().getByRole('button', { name: /COM13.*Discovered/ })).toBeTruthy()
    expect(monitor.discoverPorts).not.toHaveBeenCalled()
    expect(monitor.listPorts).not.toHaveBeenCalled()
    expect(screen.getByText('Automatic · device notifications')).toBeTruthy()
  })

  it('updates counts and logs arrivals automatically, deduplicates events and respects clearing', async () => {
    const empty: DeviceSnapshot = { ...monitoredDevices, ports: [], events: [], revision: 0, completedAt: '' }
    const monitor = installMonitor(empty)
    await act(async () => { render(<App />) })
    expect(screen.getByText('Discovering serial ports…')).toBeTruthy()
    monitor.emit(monitoredDevices)
    expect(screen.getByText('2 serial ports')).toBeTruthy()
    expect(screen.getByLabelText('2 discovered physical ports')).toBeTruthy()
    expect(screen.getAllByText('Device detected: COM13')).toHaveLength(1)
    expect(screen.getByText('Device detected: COM13').closest('.log-line')?.querySelector('time')?.textContent).toBe(new Date(windowsDevices.completedAt).toLocaleTimeString())
    monitor.emit({ ...monitoredDevices, revision: 2 })
    expect(screen.getAllByText('Device detected: COM13')).toHaveLength(1)
    fireEvent.change(screen.getByLabelText('Filter logs'), { target: { value: 'hardware' } })
    expect(screen.getByText('Device detected: COM3')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Clear logs'))
    monitor.emit({ ...monitoredDevices, revision: 3 })
    expect(screen.queryByText('Device detected: COM13')).toBeNull()
  })

  it('clears removed-device metadata, preserves history and does not interrupt the simulator', async () => {
    const monitor = installMonitor()
    await renderWorkspace()
    fireEvent.click(screen.getByText('Connect'))
    await screen.findByText('Disconnect')
    fireEvent.click(deviceExplorer().getByRole('button', { name: /COM13.*Discovered/ }))
    expect(screen.getByText('04E8')).toBeTruthy()
    monitor.emit({ ...monitoredDevices, revision: 2, ports: [monitoredDevices.ports[0]], events: [...monitoredDevices.events, { id: 3, type: 'removed', path: 'COM13', time: '2026-12-20T12:01:00.000Z' }] })
    expect(deviceExplorer().queryByRole('button', { name: /COM13.*Discovered/ })).toBeNull()
    expect(screen.queryByText('04E8')).toBeNull()
    expect(screen.queryByText('OS device status')).toBeNull()
    expect(screen.getByText(/Live metadata has been cleared/)).toBeTruthy()
    expect(screen.getByText('Device detected: COM13')).toBeTruthy()
    expect(screen.getByText('Device removed: COM13')).toBeTruthy()
    expect(screen.getByText('Simulator: Connected')).toBeTruthy()
    fireEvent.click(deviceExplorer().getByRole('button', { name: /Field sensor/ }))
    expect(screen.getByText('Disconnect')).toBeTruthy()
  })

  it('retains a reliable identity across a changed COM number without selecting an unrelated replacement', async () => {
    const monitor = installMonitor()
    await act(async () => { render(<App />) })
    const explorer = within(screen.getByLabelText('Device explorer'))
    fireEvent.click(explorer.getByRole('button', { name: /COM13.*Discovered/ }))
    monitor.emit({ ...monitoredDevices, revision: 2, ports: [monitoredDevices.ports[0]], events: [] })
    monitor.emit({ ...monitoredDevices, revision: 3, ports: [monitoredDevices.ports[0], { ...monitoredDevices.ports[1], deviceKey: 'unrelated-device', friendlyName: 'Different modem', vendorId: '9999' }], events: [] })
    expect(screen.getByText(/Live metadata has been cleared/)).toBeTruthy()
    expect(screen.queryByText('9999')).toBeNull()
    expect(explorer.getByRole('button', { name: /Different modem.*COM13/ }).getAttribute('aria-pressed')).toBe('false')
    monitor.emit({ ...monitoredDevices, revision: 4, ports: [monitoredDevices.ports[0], { ...monitoredDevices.ports[1], path: 'COM14' }], events: [{ id: 3, type: 'reconnected', path: 'COM14', previousPath: 'COM13', time: '2026-12-20T12:02:00.000Z' }] })
    expect(screen.queryByText(/Live metadata has been cleared/)).toBeNull()
    expect(explorer.getByRole('button', { name: /COM14.*Discovered/ }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText('Device reconnected: COM14 (previously COM13)')).toBeTruthy()
    expect(screen.getByText('04E8')).toBeTruthy()
    monitor.emit({ ...monitoredDevices, revision: 5, ports: [], events: [] })
    expect(screen.getAllByText('COM14').length).toBeGreaterThan(0)
    expect(screen.queryByText('COM13')).toBeNull()
  })

  it('shows provider failures as stale observations without claiming removal and recovers on retry', async () => {
    const monitor = installMonitor()
    await renderWorkspace()
    fireEvent.click(deviceExplorer().getByRole('button', { name: /COM13.*Discovered/ }))
    const failed: DeviceSnapshot = { ...monitoredDevices, revision: 2, partial: true, stalePaths: ['COM13'], providers: [{ source: 'serialport', status: 'ok' }, { source: 'win32-serialport', status: 'timeout' }, { source: 'win32-potsmodem', status: 'timeout' }], events: [{ id: 3, type: 'discovery-failed', time: '2026-12-20T12:03:00.000Z' }] }
    monitor.emit(failed)
    expect(deviceExplorer().getByRole('button', { name: /COM13.*Last observed/ })).toBeTruthy()
    expect(screen.getByText('STALE OBSERVATION')).toBeTruthy()
    expect(screen.queryByText(/Live metadata has been cleared/)).toBeNull()
    expect(screen.getByText(/Device discovery failure/)).toBeTruthy()
    monitor.getDeviceSnapshot.mockResolvedValue({ ...monitoredDevices, revision: 3, events: failed.events })
    await act(async () => { fireEvent.click(screen.getByText('Refresh devices')) })
    expect(deviceExplorer().getByRole('button', { name: /COM13.*Discovered/ })).toBeTruthy()
    expect(screen.queryByText('STALE OBSERVATION')).toBeNull()
    expect(monitor.discoverPorts).toHaveBeenCalledOnce()
  })

  it('shows metadata updates, keeps serial configuration collapsed and unsubscribes on unmount', async () => {
    const monitor = installMonitor()
    const view = await renderWorkspace()
    fireEvent.click(deviceExplorer().getByRole('button', { name: /COM13.*Discovered/ }))
    const configuration = screen.getByText('Serial configuration · communication disabled').closest('details')
    expect(configuration?.open).toBe(false)
    monitor.emit({ ...monitoredDevices, revision: 2, ports: [monitoredDevices.ports[0], { ...monitoredDevices.ports[1], manufacturer: 'Updated manufacturer' }], events: [{ id: 3, type: 'updated', path: 'COM13', time: '2026-12-20T12:04:00.000Z' }] })
    expect(screen.getByText('Updated manufacturer')).toBeTruthy()
    expect(screen.getByText('Device metadata updated: COM13')).toBeTruthy()
    view.unmount()
    expect(monitor.unsubscribe).toHaveBeenCalledOnce()
    monitor.emit({ ...monitoredDevices, revision: 3 })
    expect(screen.queryByText('Device detected: COM13')).toBeNull()
  })

  it('bounds retained hardware logs while allowing copy and filtering', async () => {
    const monitor = installMonitor({ ...monitoredDevices, events: [] })
    const copy = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
    await act(async () => { render(<App />) })
    expect(screen.getByText('2 serial ports found.')).toBeTruthy()
    // Exercise every snapshot, but batch the burst into one React commit.
    act(() => { for (let batch = 0; batch < 6; batch++) {
      monitor.emit({ ...monitoredDevices, revision: batch + 2, events: Array.from({ length: 100 }, (_, index) => ({ id: batch * 100 + index + 1, type: 'updated', path: `COM${batch * 100 + index + 1}`, time: monitoredDevices.completedAt })) })
    } })
    expect(document.querySelectorAll('#log .log-line')).toHaveLength(500)
    expect(screen.queryByText('Device metadata updated: COM1')).toBeNull()
    fireEvent.change(screen.getByLabelText('Search logs'), { target: { value: 'COM600' } })
    fireEvent.click(screen.getByLabelText('Copy logs'))
    await screen.findByText('Copied')
    expect(copy).toHaveBeenCalledWith(expect.stringContaining('[hardware] Device metadata updated: COM600'))
  })
})

const usbPhone: UsbDevice = {
  deviceKey: 'usb-phone-one', name: 'Android composite device', manufacturer: 'Phone manufacturer', vendorId: '04E8', productId: '6860', revision: '0414',
  classification: 'composite', source: 'windows-pnp', deviceClass: 0, driver: { name: 'usbccgp', provider: 'Microsoft', version: '10.0' },
  interfaces: [{ kind: 'function', name: 'Modem function', interfaceNumber: 2, osClass: 'Modem', driver: { name: 'modem-driver', provider: 'Device manufacturer' }, serialPorts: ['COM13'] }], serialPorts: ['COM13']
}
const usbDevicesSnapshot: DeviceSnapshot = { ...monitoredDevices, usb: { devices: [usbPhone], status: 'ok', stale: false, completedAt: monitoredDevices.completedAt } }

describe('USB inventory workspace', () => {
  it('shows USB parents separately from serial ports without counting interfaces as extra hardware', async () => {
    installMonitor(usbDevicesSnapshot)
    const view = await renderWorkspace()
    fireEvent.click(deviceExplorer().getByRole('button', { name: /Android composite device.*Composite USB device/ }))
    expect(view.container.querySelectorAll('[data-usb-key]')).toHaveLength(1)
    expect(screen.getByText('2 serial ports')).toBeTruthy()
    expect(screen.getByText('1 USB device')).toBeTruthy()
    expect(screen.getByLabelText('1 discovered USB devices')).toBeTruthy()
    const panel = within(screen.getByRole('tabpanel'))
    expect(panel.getByText('Windows Plug and Play')).toBeTruthy()
    expect(panel.getByText('COM13')).toBeTruthy()
    expect(panel.getByText('Discovered · not opened')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Connect' })).toBeNull()
    fireEvent.click(screen.getByLabelText('USB devices'))
    expect(screen.getByLabelText('USB devices').getAttribute('aria-current')).toBe('page')
  })

  it('makes every USB tab functional with keyboard navigation and reported metadata', async () => {
    installMonitor(usbDevicesSnapshot)
    await renderWorkspace()
    fireEvent.click(deviceExplorer().getByRole('button', { name: /Android composite device.*Composite USB device/ }))
    const overview = screen.getByRole('tab', { name: 'Overview' })
    overview.focus()
    fireEvent.keyDown(overview, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Descriptors' }))
    expect(screen.getByRole('tab', { name: 'Descriptors' }).getAttribute('aria-selected')).toBe('true')
    expect(within(screen.getByRole('tabpanel')).getByText('0414')).toBeTruthy()
    expect(within(screen.getByRole('tabpanel')).getByText('0x00')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Interfaces' }))
    expect(within(screen.getByRole('tabpanel')).getByText('Modem function')).toBeTruthy()
    expect(within(screen.getByRole('tabpanel')).getByText(/Windows may expose OS functions/)).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Serial ports' }))
    expect(within(screen.getByRole('tabpanel')).getByText('COM13')).toBeTruthy()
    expect(within(screen.getByRole('tabpanel')).getByText(/not additional USB devices/)).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Serial ports' }), { key: 'End' })
    expect(within(screen.getByRole('tabpanel')).getByText('usbccgp')).toBeTruthy()
    expect(within(screen.getByRole('tabpanel')).getByText('modem-driver')).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Drivers' }), { key: 'Home' })
    expect(screen.getByRole('tab', { name: 'Overview' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Overview' }), { key: 'ArrowLeft' })
    expect(screen.getByRole('tab', { name: 'Drivers' }).getAttribute('aria-selected')).toBe('true')
  })

  it('selects distinct USB devices with identical vendor and product IDs by opaque identity', async () => {
    const duplicate: UsbDevice = { ...usbPhone, deviceKey: 'usb-phone-two', manufacturer: 'Second physical device', serialPorts: [], interfaces: [] }
    const snapshot: DeviceSnapshot = { ...usbDevicesSnapshot, usb: { ...usbDevicesSnapshot.usb!, devices: [usbPhone, duplicate] } }
    const monitor = installMonitor(snapshot)
    const view = await renderWorkspace()
    const entries = deviceExplorer().getAllByRole('button', { name: /Android composite device.*Composite USB device/ })
    expect(entries).toHaveLength(2)
    fireEvent.click(entries[1])
    expect(within(screen.getByRole('tabpanel')).getByText('Second physical device')).toBeTruthy()
    monitor.emit({ ...snapshot, revision: 2, usb: { ...snapshot.usb!, devices: [usbPhone] } })
    expect(screen.getByText(/selected USB device is no longer discovered/)).toBeTruthy()
    expect(view.container.querySelector('[data-usb-key="usb-phone-one"]')?.getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryByText('04E8')).toBeNull()
    expect(screen.queryByRole('tab')).toBeNull()
  })

  it('updates USB arrival and removal events while preserving the active simulator and history', async () => {
    const monitor = installMonitor({ ...monitoredDevices, usb: { devices: [], status: 'ok', stale: false } })
    await renderWorkspace()
    fireEvent.click(screen.getByText('Connect'))
    await screen.findByText('Disconnect')
    const event = { id: 3, type: 'detected' as const, scope: 'usb' as const, path: 'Android composite device', time: monitoredDevices.completedAt }
    monitor.emit({ ...usbDevicesSnapshot, revision: 2, events: [event] })
    fireEvent.click(deviceExplorer().getByRole('button', { name: /Android composite device.*Composite USB device/ }))
    expect(screen.getByText('USB device detected: Android composite device')).toBeTruthy()
    monitor.emit({ ...usbDevicesSnapshot, revision: 3, usb: { ...usbDevicesSnapshot.usb!, devices: [] }, events: [event, { ...event, id: 4, type: 'removed' }] })
    expect(screen.getByText(/selected USB device is no longer discovered/)).toBeTruthy()
    expect(screen.getByText('USB device removed: Android composite device')).toBeTruthy()
    expect(screen.getByText('USB device detected: Android composite device')).toBeTruthy()
    expect(screen.getByText('Simulator: Connected')).toBeTruthy()
    fireEvent.click(deviceExplorer().getByRole('button', { name: /Field sensor/ }))
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy()
  })

  it('retains stale USB observations through a partial failure independently of serial results', async () => {
    const monitor = installMonitor(usbDevicesSnapshot)
    await renderWorkspace()
    fireEvent.click(deviceExplorer().getByRole('button', { name: /Android composite device.*Composite USB device/ }))
    monitor.emit({ ...usbDevicesSnapshot, revision: 2, usb: { ...usbDevicesSnapshot.usb!, status: 'partial', stale: true, message: 'One OS USB query failed.' } })
    expect(screen.getByText(/Partial USB inventory/)).toBeTruthy()
    expect(screen.getByText('One OS USB query failed.')).toBeTruthy()
    expect(deviceExplorer().getByRole('button', { name: /Android composite device.*Last observed/ })).toBeTruthy()
    expect(screen.getByText('STALE OBSERVATION')).toBeTruthy()
    expect(screen.getByText('2 serial ports found.')).toBeTruthy()
    expect(screen.queryByText(/selected USB device is no longer discovered/)).toBeNull()
    monitor.emit({ ...usbDevicesSnapshot, revision: 3 })
    expect(screen.queryByText('STALE OBSERVATION')).toBeNull()
    expect(screen.queryByText('One OS USB query failed.')).toBeNull()
  })

  it('reports absent metadata and unavailable browser inventory without fabricating descriptor values', async () => {
    const unknown: UsbDevice = { deviceKey: 'unknown-usb', classification: 'device', source: 'linux-sysfs', interfaces: [], serialPorts: [] }
    installMonitor({ ...monitoredDevices, usb: { devices: [unknown], status: 'ok', stale: false } })
    const view = await renderWorkspace()
    const unknownEntry = deviceExplorer().getByRole('button', { name: /^USB device.*Discovered.*0 reported functions/ })
    expect(unknownEntry.getAttribute('data-usb-key')).toBe('unknown-usb')
    fireEvent.click(unknownEntry)
    fireEvent.click(screen.getByRole('tab', { name: 'Descriptors' }))
    expect(within(screen.getByRole('tabpanel')).getAllByText('Not reported')).toHaveLength(8)
    fireEvent.click(screen.getByRole('tab', { name: 'Interfaces' }))
    expect(within(screen.getByRole('tabpanel')).getByText('No interface information reported.')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Drivers' }))
    expect(within(screen.getByRole('tabpanel')).getByText('Driver details were not reported.')).toBeTruthy()
    view.unmount(); delete window.portScope; render(<App />)
    expect(screen.getByText('USB discovery unavailable in browser Simulator preview.')).toBeTruthy()
    expect(deviceExplorer().queryByRole('button', { name: /^USB device.*Discovered.*0 reported functions/ })).toBeNull()
  })
})
