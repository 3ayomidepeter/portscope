import { afterEach, describe, expect, it, vi } from 'vitest'
import { CIM_MAX_BUFFER, CIM_TIMEOUT_MS, createWindowsCimProvider, type CimExecutor } from './windows-cim'

const output = (serialPorts: unknown = [], modems: unknown = []) => ({ stdout: JSON.stringify({ serialPorts: { ok: true, devices: serialPorts }, modems: { ok: true, devices: modems } }) })
const create = (execute: CimExecutor, timeoutMs?: number) => createWindowsCimProvider({ platform: 'win32', systemRoot: 'C:\\Windows', execute, timeoutMs })
afterEach(() => vi.useRealTimers())

describe('Windows CIM read-only provider', () => {
  it('uses an absolute PowerShell executable, fixed queries, bounded output and no profile or shell', async () => {
    const execute = vi.fn<CimExecutor>().mockResolvedValue(output([{ DeviceID: ' COM3 ', Name: 'Management interface', Private: 'not exposed' }], [{ AttachedTo: 'COM13', Name: 'USB modem', PNPDeviceID: 'USB\\VID_04E8&PID_6860', Status: 'OK' }]))
    const result = await create(execute)()
    expect(result.serialPorts).toEqual({ ok: true, devices: [{ DeviceID: 'COM3', Name: 'Management interface' }] })
    expect(result.modems).toEqual({ ok: true, devices: [{ AttachedTo: 'COM13', Name: 'USB modem', PNPDeviceID: 'USB\\VID_04E8&PID_6860', Status: 'OK' }] })
    const [file, args, options] = execute.mock.calls[0]
    expect(file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(args.slice(0, -1)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
    const command = Buffer.from(args.at(-1)!, 'base64').toString('utf16le')
    expect(command).toContain("Read-DeviceClass 'Win32_SerialPort'")
    expect(command).toContain("Read-DeviceClass 'Win32_POTSModem'")
    expect(command).toContain('Get-CimInstance -ClassName $ClassName -OperationTimeoutSec 5')
    expect(command).toContain("Get-PnpDeviceProperty -InstanceId $Ids -KeyName 'DEVPKEY_Device_Capabilities'")
    expect(command).toContain('-band 0x10')
    expect(command).not.toMatch(/COM13|04E8|6860|Invoke-CimMethod|Set-CimInstance|Remove-CimInstance/)
    expect(options).toEqual({ encoding: 'utf8', windowsHide: true, timeout: CIM_TIMEOUT_MS, maxBuffer: CIM_MAX_BUFFER, signal: expect.any(AbortSignal) })
  })

  it('accepts singleton results, UTF-8 BOM, null lists and missing optional metadata', async () => {
    const data = output({ DeviceID: 'COM3', Name: null, Manufacturer: 123 }, null)
    const provider = create(async () => ({ stdout: '\uFEFF' + data.stdout }))
    expect(await provider()).toEqual({ serialPorts: { ok: true, devices: [{ DeviceID: 'COM3' }] }, modems: { ok: true, devices: [] } })
    expect(await create(async () => output())()).toEqual({ serialPorts: { ok: true, devices: [] }, modems: { ok: true, devices: [] } })
  })

  it('retains only explicit boolean uniqueness evidence from the optional read-only capability query', async () => {
    const result = await create(async () => output([
      { DeviceID: 'COM3', UniqueId: true }, { DeviceID: 'COM4', UniqueId: false },
      { DeviceID: 'COM5', UniqueId: 'true' }, { DeviceID: 'COM6', UniqueId: 16 },
    ]))()
    expect(result.serialPorts).toEqual({ ok: true, devices: [
      { DeviceID: 'COM3', UniqueId: true }, { DeviceID: 'COM4', UniqueId: false },
      { DeviceID: 'COM5' }, { DeviceID: 'COM6' },
    ] })
  })

  it('preserves the successful class when the other class reports failure and hides raw errors', async () => {
    const result = await create(async () => ({ stdout: JSON.stringify({ serialPorts: { ok: false, error: 'private device identifier' }, modems: { ok: true, devices: [{ AttachedTo: 'COM13' }] } }) }))()
    expect(result).toEqual({ serialPorts: { ok: false, error: { code: 'query-failed', message: 'Windows serial-port discovery is unavailable.' } }, modems: { ok: true, devices: [{ AttachedTo: 'COM13' }] } })
  })

  it.each(['not json', '{}', '[]', '{"serialPorts":{"ok":true},"modems":{"ok":true,"devices":[]}}', '{"serialPorts":{"ok":true,"devices":[1]},"modems":{"ok":true,"devices":[]}}'])('rejects malformed output: %s', async stdout => {
    await expect(create(async () => ({ stdout }))()).rejects.toMatchObject({ code: 'invalid-output' })
  })

  it('rejects oversized output and fields even with an injected executor', async () => {
    await expect(create(async () => ({ stdout: ' '.repeat(CIM_MAX_BUFFER + 1) }))()).rejects.toMatchObject({ code: 'invalid-output' })
    await expect(create(async () => output([{ Name: 'x'.repeat(2049) }]))()).rejects.toMatchObject({ code: 'invalid-output' })
    await expect(create(async () => output(Array.from({ length: 4097 }, () => ({}))))()).rejects.toMatchObject({ code: 'invalid-output' })
  })

  it('normalizes process failures without leaking stderr and can retry', async () => {
    const execute = vi.fn<CimExecutor>().mockRejectedValueOnce(Object.assign(new Error('sensitive stderr'), { code: 'ENOENT' })).mockResolvedValueOnce(output())
    const provider = create(execute)
    await expect(provider()).rejects.toMatchObject({ code: 'unavailable', message: 'Windows device discovery could not run.' })
    await expect(provider()).resolves.toEqual({ serialPorts: { ok: true, devices: [] }, modems: { ok: true, devices: [] } })
    await expect(create(async () => { throw Object.assign(new Error('raw output'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }) })()).rejects.toMatchObject({ code: 'invalid-output' })
  })

  it('enforces its timeout, aborts the subprocess and clears timers', async () => {
    vi.useFakeTimers()
    const execute = vi.fn<CimExecutor>().mockImplementation(() => new Promise(() => {}))
    const result = create(execute, 10)()
    const assertion = expect(result).rejects.toMatchObject({ code: 'timeout' })
    await vi.advanceTimersByTimeAsync(10)
    await assertion
    expect(execute.mock.calls[0][2].signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels active work, removes abort listeners and ignores a late result', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    let finish!: (value: { stdout: string }) => void
    const execute = vi.fn<CimExecutor>().mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const result = create(execute)(controller.signal)
    controller.abort()
    await expect(result).rejects.toMatchObject({ code: 'aborted' })
    expect(execute.mock.calls[0][2].signal.aborted).toBe(true)
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(vi.getTimerCount()).toBe(0)
    finish(output([{ DeviceID: 'COM13' }]))
    await Promise.resolve()
    expect(execute).toHaveBeenCalledTimes(1)
    await expect(create(execute)(controller.signal)).rejects.toMatchObject({ code: 'aborted' })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('clears the timeout and abort listener after a successful result', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    await create(async () => output())(controller.signal)
    expect(vi.getTimerCount()).toBe(0)
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
  })

  it.each(['darwin', 'linux'] as const)('never starts Windows discovery on %s', async platform => {
    const execute = vi.fn<CimExecutor>()
    expect(await createWindowsCimProvider({ platform, execute })()).toEqual({ serialPorts: { ok: true, devices: [] }, modems: { ok: true, devices: [] } })
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects unbounded timeout configuration and relative or network system roots', async () => {
    for (const timeoutMs of [0, -1, NaN, Infinity, 30_001]) expect(() => createWindowsCimProvider({ timeoutMs })).toThrow(RangeError)
    const execute = vi.fn<CimExecutor>()
    for (const systemRoot of ['Windows', '\\\\host\\Windows']) await expect(createWindowsCimProvider({ platform: 'win32', systemRoot, execute })()).rejects.toMatchObject({ code: 'unavailable' })
    expect(execute).not.toHaveBeenCalled()
  })
})
