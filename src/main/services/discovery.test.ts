import { describe, expect, it, vi } from 'vitest'
import { createDiscovery } from './discovery'
describe('serial discovery', () => {
  it('returns whitelisted ports, omits missing metadata and removes duplicates', async () => {
    const list = createDiscovery(async () => [{ path: 'COM1', manufacturer: 'Maker', vendorId: '1234', serialNumber: 'private' }, { path: 'COM1' }, { path: 'COM2' }, {}])
    expect(await list()).toEqual([{ path: 'COM1', manufacturer: 'Maker', vendorId: '1234' }, { path: 'COM2' }])
    expect(await createDiscovery(async () => [])()).toEqual([])
  })
  it('retries after native failure and coalesces requests', async () => {
    let complete!: (value: { path: string }[]) => void
    const loader = vi.fn().mockRejectedValueOnce(new Error('native unavailable')).mockImplementation(() => new Promise(resolve => { complete = resolve }))
    const list = createDiscovery(loader)
    await expect(list()).rejects.toThrow('native unavailable')
    const a = list(), b = list(); await Promise.resolve()
    expect(loader).toHaveBeenCalledTimes(2)
    complete([{ path: 'COM2' }])
    expect(await a).toEqual([{ path: 'COM2' }]); expect(await b).toEqual([{ path: 'COM2' }])
  })
})
