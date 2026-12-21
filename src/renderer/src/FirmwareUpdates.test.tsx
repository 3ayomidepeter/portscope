import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { FirmwareAPI, FirmwareSnapshot } from '../../shared/contracts/firmware'
import type { ExternalEmulatorSnapshot } from '../../shared/contracts/emulator'
import { FirmwareUpdates } from './FirmwareUpdates'
import { useFirmware } from './hooks/useFirmware'
import App from './App'

const connected: ExternalEmulatorSnapshot = { revision: 1, state: 'connected', port: 8765, version: '1.0.0', txBytes: 10, rxBytes: 20, info: { name: 'PortScope Test Device', id: 'EMU-001', firmware: '1.0.0', hardware: '1.0', state: 'READY' } }
const initial: FirmwareSnapshot = { revision: 0, enabled: true, state: 'idle', confirmedBytes: 0, totalBytes: 0, txBytes: 0, rxBytes: 0, bytesPerSecond: 0, etaSeconds: null, progress: 0, canResume: false, events: [] }
const pkg: NonNullable<FirmwareSnapshot['package']> = { fileName: 'fixture-1.1.0.psfw', formatVersion: 1, deviceModel: 'PortScope Test Device', hardware: ['1.0'], firmwareVersion: '1.1.0', payloadSize: 32768, sha256: 'a'.repeat(64), packageDigest: 'b'.repeat(64), signature: 'unsigned-development', integrity: 'verified' }

function fixture(patch: Partial<FirmwareSnapshot> = {}) {
  let snapshot: FirmwareSnapshot = { ...initial, ...patch }
  let listener: (value: FirmwareSnapshot) => void = () => {}
  const order: string[] = [], unsubscribe = vi.fn()
  const change = (value: Partial<FirmwareSnapshot>) => snapshot = { ...snapshot, ...value, revision: snapshot.revision + 1 }
  const api: FirmwareAPI = {
    status: vi.fn(async () => { order.push('status'); return snapshot }),
    selectPackage: vi.fn(async () => change({ package: pkg, totalBytes: pkg.payloadSize, state: 'ready' })),
    start: vi.fn(async () => change({ state: 'transferring' })),
    resume: vi.fn(async () => change({ state: 'transferring', canResume: false })),
    cancel: vi.fn(async () => change({ state: 'cancelled', canResume: true })),
    onState: vi.fn(receive => { order.push('subscribe'); listener = receive; return unsubscribe }),
  }
  return { api, order, unsubscribe, change, snapshot: () => snapshot, emit: (value: Partial<FirmwareSnapshot>) => act(() => listener(change(value))), deliver: (value: FirmwareSnapshot) => act(() => listener(value)) }
}

function Harness({ api, emulator = connected, showEmulator = () => {} }: { api?: FirmwareAPI; emulator?: ExternalEmulatorSnapshot; showEmulator?: () => void }) {
  const firmware = useFirmware(api)
  return <FirmwareUpdates firmware={firmware} emulator={emulator} showEmulator={showEmulator}/>
}
const disabled = (name: string) => (screen.getByRole('button', { name }) as HTMLButtonElement).disabled

beforeEach(() => { localStorage.clear(); delete window.portScope })
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('development emulator firmware interface', () => {
  it('omits firmware navigation in browser and when main disables the feature', async () => {
    const browser = render(<App/>)
    expect(screen.queryByRole('button', { name: 'Firmware updates' })).toBeNull()
    browser.unmount()
    const context = fixture({ enabled: false })
    window.portScope = { send: vi.fn(), command: vi.fn(), listPorts: vi.fn().mockResolvedValue([]), firmware: context.api }
    render(<App/>)
    await waitFor(() => expect(context.api.status).toHaveBeenCalledOnce())
    expect(screen.queryByRole('button', { name: 'Firmware updates' })).toBeNull()
    expect(context.api.selectPackage).not.toHaveBeenCalled()
  })

  it('provides functional development-only navigation and returns to the external emulator', async () => {
    const context = fixture()
    localStorage.setItem('portscope-theme', 'light')
    window.portScope = { send: vi.fn(), command: vi.fn(), listPorts: vi.fn().mockResolvedValue([]), firmware: context.api }
    const view = render(<App/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Firmware updates' }))
    expect(screen.getByRole('region', { name: 'Firmware updates' })).toBeTruthy()
    expect(view.container.querySelector('.workspace')?.classList.contains('firmware-active')).toBe(true)
    expect(document.documentElement.dataset.theme).toBe('light')
    fireEvent.click(screen.getByRole('button', { name: 'Toggle theme' }))
    expect(document.documentElement.dataset.theme).toBe('dark')
    fireEvent.click(screen.getByRole('button', { name: 'Open emulator connection' }))
    expect(screen.getByLabelText('External emulator inspector')).toBeTruthy()
    expect(view.container.querySelector('.workspace')?.classList.contains('firmware-active')).toBe(false)
  })

  it('uses the native picker without passing paths and renders untrusted package metadata as text', async () => {
    const context = fixture()
    vi.mocked(context.api.selectPackage).mockImplementation(async () => context.change({ state: 'ready', package: { ...pkg, fileName: '<script>not-a-command</script>.psfw' }, compatibility: 'Compatible hardware 1.0' }))
    const view = render(<Harness api={context.api}/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Choose firmware file' }))
    await screen.findByText('<script>not-a-command</script>.psfw')
    expect(context.api.selectPackage).toHaveBeenCalledWith()
    expect(view.container.querySelector('script')).toBeNull()
    expect(screen.getByText('SHA-256 verified')).toBeTruthy()
    expect(screen.getByText('Unsigned development fixture')).toBeTruthy()
    expect(screen.getByText(/does not authenticate a publisher/)).toBeTruthy()
    expect(context.order).toEqual(['subscribe', 'status'])
  })

  it('requires an external connection and passes only the selected bounded chunk size to main', async () => {
    const context = fixture({ state: 'ready', package: pkg })
    const view = render(<Harness api={context.api} emulator={{ ...connected, state: 'disconnected' }}/>)
    await screen.findByText(pkg.fileName)
    expect(disabled('Transfer to emulator')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Transfer to emulator' }))
    expect(context.api.start).not.toHaveBeenCalled()
    view.rerender(<Harness api={context.api}/>)
    fireEvent.change(screen.getByLabelText('Firmware chunk size'), { target: { value: '1024' } })
    fireEvent.click(screen.getByRole('button', { name: 'Transfer to emulator' }))
    await waitFor(() => expect(context.api.start).toHaveBeenCalledWith({ chunkSize: 1024 }))
    await screen.findByRole('status', { name: '' })
    expect(disabled('Transfer to emulator')).toBe(true)
    expect(disabled('Choose firmware file')).toBe(true)
  })

  it('shows actual published progress and counters while rejecting late status and state snapshots', async () => {
    const context = fixture()
    let finish!: (value: FirmwareSnapshot) => void
    vi.mocked(context.api.status).mockImplementation(() => new Promise(resolve => { finish = resolve }))
    render(<Harness api={context.api}/>)
    context.emit({ revision: 5, state: 'transferring', package: pkg, confirmedBytes: 13107, totalBytes: 32768, progress: 40, txBytes: 14000, rxBytes: 200, bytesPerSecond: 2500, etaSeconds: 8 })
    await screen.findByText('40.0%')
    await act(async () => finish(initial))
    context.deliver({ ...initial, revision: 0 })
    expect((screen.getByRole('progressbar') as HTMLProgressElement).value).toBe(40)
    expect(screen.getByText('13,107 / 32,768 B')).toBeTruthy()
    expect(screen.getByText('TX 14,000 B · RX 200 B')).toBeTruthy()
    expect(screen.getByText('2,500 B/s')).toBeTruthy()
    expect(screen.getByText('8 s')).toBeTruthy()
  })

  it('cancels active work while a start call is pending, preserves checkpoint and resumes explicitly', async () => {
    const context = fixture({ state: 'ready', package: pkg })
    let finish!: (value: FirmwareSnapshot) => void
    vi.mocked(context.api.start).mockImplementation(() => new Promise(resolve => { finish = resolve }))
    render(<Harness api={context.api}/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Transfer to emulator' }))
    context.emit({ state: 'transferring', confirmedBytes: 8192, totalBytes: 32768, progress: 25 })
    expect(disabled('Cancel transfer')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel transfer' }))
    await screen.findByText('Transfer cancelled')
    expect(screen.getByText(/same persistent state directory/)).toBeTruthy()
    await act(async () => finish(context.snapshot()))
    expect(disabled('Transfer to emulator')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Resume confirmed checkpoint' }))
    await waitFor(() => expect(context.api.resume).toHaveBeenCalledWith())
    expect(context.api.start).toHaveBeenCalledOnce()
    expect(context.api.cancel).toHaveBeenCalledOnce()
  })

  it('surfaces transfer failures without changing the current emulated firmware or inventing completion', async () => {
    const context = fixture({ state: 'ready', package: pkg })
    vi.mocked(context.api.start).mockRejectedValueOnce(Error('Device identity or package digest mismatch'))
    render(<Harness api={context.api}/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Transfer to emulator' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Device identity or package digest mismatch')
    const details = within(screen.getByLabelText('Connected emulator'))
    expect(details.getByText('1.0.0')).toBeTruthy()
    expect(screen.queryByText(/simulated activation completed/)).toBeNull()
    context.emit({ state: 'interrupted', canResume: true, error: 'Connection lost before activation' })
    expect(screen.getByText(/previous active firmware/)).toBeTruthy()
  })

  it('shows completion only after main confirms verification and displays bounded timestamped history', async () => {
    const context = fixture({ package: pkg, state: 'transferring' })
    render(<Harness api={context.api}/>)
    await screen.findByText(pkg.fileName)
    context.emit({ state: 'completed', progress: 100, device: { deviceId: 'EMU-001', deviceModel: 'PortScope Test Device', hardwareRevision: '1.0', firmwareVersion: '1.1.0' }, events: Array.from({ length: 105 }, (_, index) => ({ time: new Date(1700000000000 + index * 1000).toISOString(), message: `Acknowledged chunk ${index}` })) })
    expect(screen.getByText(/emulator reports firmware 1.1.0/)).toBeTruthy()
    const history = screen.getByRole('log', { name: 'Firmware events' })
    expect(within(history).queryByText('Acknowledged chunk 4')).toBeNull()
    expect(within(history).getByText('Acknowledged chunk 5')).toBeTruthy()
    expect(history.querySelectorAll('time')).toHaveLength(100)
    expect(disabled('Transfer to emulator')).toBe(true)
  })

  it('unsubscribes and ignores a pending status request after unmount', async () => {
    const context = fixture()
    let finish!: (value: FirmwareSnapshot) => void
    vi.mocked(context.api.status).mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const view = render(<Harness api={context.api}/>)
    view.unmount()
    await act(async () => finish(context.snapshot()))
    expect(context.unsubscribe).toHaveBeenCalledOnce()
    expect(context.api.status).toHaveBeenCalledOnce()
  })

  it('separates the current connection from metadata retained for an earlier firmware target', async () => {
    const context = fixture({ state: 'completed', package: pkg, device: { deviceId: 'PREVIOUS-EMU', deviceModel: 'Previous device', hardwareRevision: '1.0', firmwareVersion: '1.1.0' } })
    const other: ExternalEmulatorSnapshot = { ...connected, port: 9001, version: '2.0.0', info: { name: 'Different emulator', id: 'CURRENT-EMU', firmware: '2.0.0', hardware: '2.0', state: 'READY' } }
    const view = render(<Harness api={context.api} emulator={other}/>)
    await screen.findByText('PREVIOUS-EMU')
    const current = within(screen.getByRole('region', { name: 'Connected emulator' }))
    expect(current.getByText('CURRENT-EMU')).toBeTruthy()
    expect(current.getByText('2.0.0')).toBeTruthy()
    expect(current.getByText('Connected · 127.0.0.1:9001')).toBeTruthy()
    expect(current.queryByText('PREVIOUS-EMU')).toBeNull()
    expect(current.queryByText('1.1.0')).toBeNull()
    const previous = within(screen.getByRole('region', { name: 'Last verified firmware target' }))
    expect(previous.getByText('PREVIOUS-EMU')).toBeTruthy()
    expect(previous.getByText('1.1.0')).toBeTruthy()
    view.rerender(<Harness api={context.api} emulator={{ ...other, state: 'disconnected' }}/>)
    expect(current.queryByText('CURRENT-EMU')).toBeNull()
    expect(current.queryByText('2.0.0')).toBeNull()
    expect(previous.getByText('PREVIOUS-EMU')).toBeTruthy()
  })

  it('locks the new-transfer chunk selector while resume uses the saved checkpoint setting', async () => {
    const context = fixture({ state: 'interrupted', package: pkg, canResume: true, confirmedBytes: 1024 })
    render(<Harness api={context.api}/>)
    const selector = await screen.findByLabelText('Firmware chunk size') as HTMLSelectElement
    expect(selector.disabled).toBe(true)
    expect(screen.getByText(/Resume preserves the chunk size recorded in the checkpoint/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Resume confirmed checkpoint' }))
    await waitFor(() => expect(context.api.resume).toHaveBeenCalledWith())
    expect(context.api.start).not.toHaveBeenCalled()
  })
})
