// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { UpdateAPI, UpdateSnapshot } from '../../shared/contracts/updates'
import { UpdateSettings } from './UpdateSettings'
import App from './App'

function fixture(overrides: Partial<UpdateSnapshot> = {}) {
  let current: UpdateSnapshot = {
    state: 'idle', version: '0.1.0', availableVersion: null, platform: 'win32', arch: 'x64', simulated: false,
    lastCheck: null, progress: 0, releaseNotes: '', message: 'Ready to check', automaticChecks: false,
    errorCode: null, canCheck: true, canDownload: false, canCancel: false, canInstall: false, ...overrides,
  }
  const status = () => ({ ...current })
  const api: UpdateAPI = {
    status: vi.fn(async () => status()), check: vi.fn(async () => status()), download: vi.fn(async () => status()),
    cancelDownload: vi.fn(async () => status()), install: vi.fn(async () => status()),
    setAutomaticChecks: vi.fn(async enabled => { current = { ...current, automaticChecks: enabled }; return status() }),
  }
  return { api, status, change(values: Partial<UpdateSnapshot>) { current = { ...current, ...values }; return status() } }
}

beforeEach(() => { localStorage.clear(); delete window.portScope })
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('application update settings', () => {
  it('uses production capabilities and renders metadata as text without exposing simulation controls', async () => {
    const { api } = fixture({ state: 'available', availableVersion: '0.1.1', canDownload: true, releaseNotes: '<script>unsafe()</script>' })
    const { container } = render(<UpdateSettings api={api}/>)
    await screen.findByText('0.1.1')
    expect(screen.queryByLabelText('Update simulation scenario')).toBeNull()
    expect(screen.getByText('<script>unsafe()</script>')).toBeTruthy()
    expect(container.querySelector('script')).toBeNull()
    expect((screen.getByRole('button', { name: 'Download update' }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: 'Restart and install' }) as HTMLButtonElement).disabled).toBe(true)
    expect(api.download).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))
    await waitFor(() => expect(api.check).toHaveBeenCalledWith(undefined))
  })

  it('keeps cancellation usable while a download is pending and displays actual polled progress', async () => {
    const context = fixture({ state: 'available', availableVersion: '0.1.1', canDownload: true })
    let finish!: (value: UpdateSnapshot) => void
    vi.spyOn(context.api, 'download').mockImplementation(() => {
      context.change({ state: 'downloading', progress: 38, canCheck: false, canDownload: false, canCancel: true })
      return new Promise(resolve => { finish = resolve })
    })
    vi.spyOn(context.api, 'cancelDownload').mockImplementation(async () => {
      const cancelled = context.change({ state: 'available', progress: 0, canCheck: true, canDownload: true, canCancel: false, message: 'Download cancelled', errorCode: 'cancelled' })
      finish(cancelled)
      return cancelled
    })
    render(<UpdateSettings api={context.api}/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Download update' }))
    await waitFor(() => expect((screen.getByRole('progressbar') as HTMLProgressElement).value).toBe(38))
    expect((screen.getByRole('button', { name: 'Check for updates' }) as HTMLButtonElement).disabled).toBe(true)
    const cancel = screen.getByRole('button', { name: 'Cancel download' }) as HTMLButtonElement
    expect(cancel.disabled).toBe(false)
    fireEvent.click(cancel)
    await screen.findByText('Download cancelled')
    expect(context.api.download).toHaveBeenCalledOnce()
    expect(context.api.cancelDownload).toHaveBeenCalledOnce()
  })

  it('delegates restart confirmation to main and follows installation capability changes', async () => {
    const context = fixture({ state: 'ready', progress: 100, canInstall: true, canCheck: false })
    const confirm = vi.spyOn(window, 'confirm')
    vi.spyOn(context.api, 'install').mockImplementation(async () => context.change({ canInstall: false, message: 'Device session active; installation blocked' }))
    render(<UpdateSettings api={context.api}/>)
    fireEvent.click(await screen.findByRole('button', { name: 'Restart and install' }))
    await screen.findByText('Device session active; installation blocked')
    expect(context.api.install).toHaveBeenCalledWith(true)
    expect(confirm).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Restart and install' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('saves the automatic-check preference and restores the main-process value on remount', async () => {
    const { api } = fixture()
    const view = render(<UpdateSettings api={api}/>)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Automatically check on startup' }))
    await waitFor(() => expect(api.setAutomaticChecks).toHaveBeenCalledWith(true))
    view.unmount()
    render(<UpdateSettings api={api}/>)
    expect((await screen.findByRole('checkbox', { name: 'Automatically check on startup' }) as HTMLInputElement).checked).toBe(true)
  })

  it('labels development simulation, reports errors and keeps unsupported actions disabled', async () => {
    const { api } = fixture({ simulated: true })
    vi.spyOn(api, 'check').mockRejectedValueOnce(Error('Network unavailable'))
    const view = render(<UpdateSettings api={api}/>)
    const selector = await screen.findByLabelText('Update simulation scenario')
    fireEvent.change(selector, { target: { value: 'network-error' } })
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))
    await screen.findByRole('alert')
    expect(api.check).toHaveBeenCalledWith('network-error')
    expect(screen.getByText('Network unavailable')).toBeTruthy()
    view.unmount()
    const unsupported = fixture({ state: 'unsupported', canCheck: false, message: 'Use a manual update for this distribution' })
    render(<UpdateSettings api={unsupported.api}/>)
    await screen.findByText('Use a manual update for this distribution')
    for (const button of screen.getAllByRole('button')) expect((button as HTMLButtonElement).disabled).toBe(true)
  })

  it('does not schedule another poll after unmounting during a pending status request', async () => {
    const context = fixture()
    let finish!: (value: UpdateSnapshot) => void
    vi.spyOn(context.api, 'status').mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const timer = vi.spyOn(globalThis, 'setTimeout')
    const view = render(<UpdateSettings api={context.api}/>)
    view.unmount()
    timer.mockClear()
    await act(async () => { finish(context.status()); await Promise.resolve() })
    expect(timer).not.toHaveBeenCalled()
  })

  it('displays the packaged version throughout the workspace rather than a fixed release number', async () => {
    const { api } = fixture({ version: '0.1.1' })
    window.portScope = { send: vi.fn(), command: vi.fn(), listPorts: vi.fn().mockResolvedValue([]), updates: api }
    const { container } = render(<App />)
    await waitFor(() => expect(container.querySelector('.status-right')?.textContent).toBe('v0.1.1'))
    expect(container.querySelector('.sidebar-bottom')?.textContent).toContain('v0.1.1')
  })
})
