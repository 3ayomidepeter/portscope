import { describe, expect, it, vi } from 'vitest'
import { UpdateService } from './update-service'

describe('update simulator', () => {
  const make = (simulated = true, active = false) => new UpdateService('0.1.0', 'win32', 'x64', simulated, () => active, () => {})
  it('checks, downloads only after consent, and confirms a simulated install', async () => {
    const service = make(); expect(service.status().state).toBe('idle')
    expect((await service.check('available')).state).toBe('available')
    expect((await service.download()).state).toBe('ready')
    await expect(service.install(false)).rejects.toThrow('confirmation')
    expect((await service.install(true)).state).toBe('idle')
  })
  it('reports network, interruption and verification errors', async () => {
    const service = make(); expect((await service.check('network-error')).state).toBe('error')
    for (const scenario of ['interrupted', 'verification-error'] as const) { await service.check(scenario); expect((await service.download()).state).toBe('error') }
    expect((await service.check('none')).state).toBe('up-to-date')
  })
  it('prevents concurrent operations and active-session installation', async () => {
    const service = make(true, true); const check = service.check('available'); await expect(service.check()).rejects.toThrow('progress'); await check; await service.download(); await expect(service.install(true)).rejects.toThrow('active device')
  })
  it('keeps production disabled and persists preference via injected storage', async () => {
    const save = vi.fn(); const service = new UpdateService('0.1.0', 'linux', 'x64', false, () => false, save)
    expect((await service.check()).state).toBe('disabled'); await expect(service.download()).rejects.toThrow(); await expect(service.install(true)).rejects.toThrow(); service.setAutomaticChecks(true); expect(save).toHaveBeenCalledWith(true)
  })
  it('cancels simulated downloads and allows an explicitly requested retry', async () => {
    const service = make()
    await service.check('available')
    const download = service.download()
    expect(service.status().canCancel).toBe(true)
    expect(await service.cancelDownload()).toMatchObject({ state: 'available', errorCode: 'cancelled', canDownload: true })
    expect((await download).state).toBe('available')
    expect((await service.download()).state).toBe('ready')
    service.dispose()
  })
  it('removes pending simulator timers on disposal and refuses later requests', async () => {
    vi.useFakeTimers()
    try {
      const service = make()
      const pending = service.check('available')
      expect(vi.getTimerCount()).toBe(1)
      service.dispose()
      expect(vi.getTimerCount()).toBe(0)
      expect((await pending).state).toBe('disabled')
      await expect(service.check()).rejects.toThrow('disposed')
    } finally { vi.useRealTimers() }
  })
})
