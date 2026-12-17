import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
    window.portScope = { send: vi.fn(), listPorts: vi.fn().mockResolvedValue([{ path: 'COM9', manufacturer: '<Maker>' }]) }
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
    window.portScope = { send: vi.fn(), listPorts }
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
    window.portScope = { listPorts, send: vi.fn().mockResolvedValue({ status: 'Connected', version: '—', reply: 'ready' }) }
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
})
