// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import App from './App'

beforeEach(() => { localStorage.clear(); delete window.portScope })
afterEach(() => { cleanup(); vi.restoreAllMocks() })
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
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: /COM9.*Discovered/ }))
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
    render(<App />)
    fireEvent.click(screen.getByText('Connect'))
    await screen.findByText('Disconnect')
    fireEvent.click(await screen.findByRole('button', { name: /COM5.*Discovered/ }))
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
})
