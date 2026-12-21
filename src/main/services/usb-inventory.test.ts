import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUsbDiscovery } from './usb-discovery'
import {
  createUsbInventoryProvider, parseMacUsbInventory, parseWindowsUsbInventory,
  USB_INVENTORY_MAX_BUFFER, USB_INVENTORY_TIMEOUT_MS,
  type UsbExecutor, type UsbInventoryFileSystem,
} from './usb-inventory'

const rootId = 'USB\\ROOT_HUB30\\ROOT'
const phoneId = 'USB\\VID_04E8&PID_6860\\PRIVATE_PHONE_ID'
const modemId = 'USB\\VID_04E8&PID_6860&MODEM\\PRIVATE_MODEM_ID'
const mtpId = 'USB\\VID_04E8&PID_6860&MS_COMP_MTP&SAMSUNG_ANDROID\\PRIVATE_MTP_ID'
const windowsOutput = (nodes: unknown[] = []) => ({ stdout: JSON.stringify({ nodes }) })
const phone = { id: phoneId, parentId: rootId, name: 'Samsung Android', manufacturer: 'SAMSUNG', hardwareIds: ['USB\\VID_04E8&PID_6860&REV_0414', 'USB\\VID_04E8&PID_6860'], compatibleIds: ['USB\\COMPOSITE'], service: 'usbccgp' }
const createWindows = (execute: UsbExecutor, timeoutMs?: number) => createUsbInventoryProvider({ platform: 'win32', systemRoot: 'C:\\Windows', execute, timeoutMs })

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('read-only Windows USB inventory', () => {
  it('uses fixed present-only PnP metadata queries with an absolute executable and bounded options', async () => {
    const execute = vi.fn<UsbExecutor>().mockResolvedValue(windowsOutput([phone]))
    const result = await createWindows(execute)()
    expect(result).toMatchObject({ source: 'windows-pnp', status: 'ok', nodes: [{ kind: 'device', vendorId: '04E8', productId: '6860' }] })
    const [file, args, options] = execute.mock.calls[0]
    expect(file).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(args.slice(0, -1)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
    const command = Buffer.from(args.at(-1)!, 'base64').toString('utf16le')
    expect(command).toContain('Get-PnpDevice -PresentOnly')
    expect(command).toContain("Get-PnpDeviceProperty -InstanceId @($Devices.InstanceId) -KeyName 'DEVPKEY_Device_Parent'")
    expect(command).toContain('Get-PnpDeviceProperty -InstanceId $UsbIds.ToArray() -KeyName $Keys')
    for (const property of ['Parent', 'HardwareIds', 'CompatibleIds', 'Service', 'DriverProvider', 'DriverVersion', 'DriverInfPath']) expect(command).toContain(`DEVPKEY_Device_${property}`)
    expect(command).toContain('ConvertTo-Json')
    expect(command).not.toMatch(/COM13|04E8|6860|CreateFile|DeviceIoControl|Set-PnpDevice|Disable-PnpDevice|Enable-PnpDevice/)
    expect(options).toEqual({ encoding: 'utf8', windowsHide: true, timeout: USB_INVENTORY_TIMEOUT_MS, maxBuffer: USB_INVENTORY_MAX_BUFFER, signal: expect.any(AbortSignal) })
  })

  it('scopes optional property lookup to exact USB ancestry instead of querying every OS node', async () => {
    const execute = vi.fn<UsbExecutor>().mockResolvedValue(windowsOutput())
    await createWindows(execute)()
    const command = Buffer.from(execute.mock.calls[0][1].at(-1)!, 'base64').toString('utf16le')
    const keys = command.match(/\$Keys = @\(([^\n]+)\)/)?.[1]
    expect(keys?.match(/DEVPKEY_Device_/g)).toHaveLength(8)
    expect(keys).not.toContain('DEVPKEY_Device_Parent')
    expect(command).not.toContain('Get-PnpDeviceProperty -InstanceId @($Devices.InstanceId) -KeyName $Keys')
    expect(command).toContain("$CurrentId = [string]$Rows[$CurrentId]['parentId']")
    expect(command).toContain('$UsbRoots.ContainsKey($CurrentId)')
    expect(command).toContain('$Seen.ContainsKey($CurrentId)')
    expect(command).toContain('$Depth -lt 64')
    expect(command.indexOf('$Parents =')).toBeLessThan(command.indexOf('$UsbIds ='))
    expect(command.indexOf('$UsbIds =')).toBeLessThan(command.indexOf('$Properties ='))
    // Check the regex after UTF-16/base64 encoding, including literal Windows
    // separators. Function suffixes never become physical USB roots.
    const pattern = command.match(/\$UsbPhysicalPattern = '([^']+)'/)?.[1]
    expect(pattern).toBeDefined()
    const physical = new RegExp(pattern!, 'i')
    expect(physical.test(phoneId)).toBe(true)
    expect(physical.test(phoneId.toLowerCase())).toBe(true)
    for (const id of [modemId, mtpId, 'USB\\VID_04E8&PID_6860&MI_01\\FUNCTION', rootId, 'ACPI\\PNP0501\\OTHER']) expect(physical.test(id)).toBe(false)
  })

  it('preserves actual parent chains for modem and WPD functions without inventing MI interface numbers', () => {
    const result = parseWindowsUsbInventory(windowsOutput([
      phone,
      { id: modemId.toLowerCase(), parentId: phoneId.toLowerCase(), name: 'SAMSUNG Mobile USB Modem', osClass: 'Modem', service: 'ssudmdm', driverProvider: 'Samsung', driverVersion: '1.2.3', driverInf: 'oem42.inf' },
      { id: mtpId, parentId: phoneId, name: 'Galaxy', osClass: 'WPD', compatibleIds: ['USB\\MS_COMP_MTP'] },
    ]).stdout)
    expect(result.status).toBe('ok')
    expect(result.nodes).toHaveLength(3)
    expect(result.nodes[0]).toMatchObject({ kind: 'device', revision: '0414', composite: true, driver: { name: 'usbccgp' } })
    expect(result.nodes[1]).toMatchObject({ id: modemId, parentId: phoneId, kind: 'function', osClass: 'Modem', driver: { name: 'ssudmdm', provider: 'Samsung', version: '1.2.3', inf: 'oem42.inf' } })
    expect(result.nodes[2]).toMatchObject({ id: mtpId, parentId: phoneId, kind: 'function' })
    for (const node of result.nodes) { expect(node.interfaceNumber).toBeUndefined(); expect(node.busNumber).toBeUndefined(); expect(node.deviceAddress).toBeUndefined() }
  })

  it('keeps separate identical products and nested physical hub children, including non-USB bridge nodes', () => {
    const hub = 'USB\\VID_1111&PID_2222\\HUB'
    const second = 'USB\\VID_04E8&PID_6860\\SECOND_PHONE'
    const bridge = 'SWD\\VENDOR\\BRIDGE'
    const result = parseWindowsUsbInventory(windowsOutput([
      { id: hub, compatibleIds: ['USB\\Class_09&SubClass_00&Prot_03'] },
      { ...phone, parentId: hub }, { id: second, parentId: hub },
      { id: bridge, parentId: phoneId, name: 'Vendor function bridge' },
      { id: modemId, parentId: bridge },
      { id: 'ACPI\\PNP0501\\OTHER', name: 'Unrelated COM port' },
    ]).stdout)
    expect(result.status).toBe('ok')
    expect(result.nodes.filter(node => node.kind === 'device').map(node => node.id)).toEqual([hub, phoneId, second])
    expect(result.nodes.find(node => node.id === bridge)).toMatchObject({ kind: 'function', parentId: phoneId })
    expect(result.nodes.find(node => node.id === modemId)?.parentId).toBe(bridge)
    expect(result.nodes[0]).toMatchObject({ deviceClass: 9, deviceSubclass: 0, deviceProtocol: 3 })
    expect(result.nodes.some(node => node.name === 'Unrelated COM port')).toBe(false)
  })

  it('returns partial for an orphan USB function while unrelated missing parents and root hubs do not invalidate discovery', () => {
    const unrelated = [{ id: 'ACPI\\UNRELATED\\ONE' }, { id: rootId, compatibleIds: ['USB\\Class_09&SubClass_00&Prot_03'] }]
    expect(parseWindowsUsbInventory(windowsOutput([phone, ...unrelated]).stdout).status).toBe('ok')
    const partial = parseWindowsUsbInventory(windowsOutput([phone, { id: modemId }, ...unrelated]).stdout)
    expect(partial).toMatchObject({ status: 'partial', nodes: [expect.objectContaining({ id: phoneId })] })
    expect(partial.message).toContain('topology')
    const bridge = 'SWD\\VENDOR\\BRIDGE'
    expect(parseWindowsUsbInventory(windowsOutput([phone, { id: modemId, parentId: bridge }, { id: bridge, parentId: modemId }]).stdout).status).toBe('partial')
  })

  it('parses only actual descriptor-ID evidence, leaves absent fields missing, and omits conflicting IDs', () => {
    const result = parseWindowsUsbInventory(windowsOutput([
      { id: phoneId, hardwareIds: ['USB\\VID_9999&PID_6860'], manufacturer: 17, osClass: 'USBDevice' },
      { id: 'USB\\VID_04E8&PID_6860&MI_0A\\FUNCTION', parentId: phoneId, compatibleIds: ['USB\\Class_02&SubClass_02&Prot_01'] },
    ]).stdout)
    expect(result.nodes[0].vendorId).toBeUndefined()
    expect(result.nodes[0].deviceClass).toBeUndefined()
    expect(result.nodes[0].manufacturer).toBeUndefined()
    expect(result.nodes[0].driver).toBeUndefined()
    expect(result.nodes[1]).toMatchObject({ kind: 'function', interfaceNumber: 10, interfaceClass: 2, interfaceSubclass: 2, interfaceProtocol: 1 })
  })

  it('rejects malformed, duplicated and oversized inventories', () => {
    for (const data of ['not json', '{}', '[]', '{"nodes":[null]}', windowsOutput([{ id: phoneId }, { id: phoneId.toLowerCase() }]).stdout, windowsOutput(Array.from({ length: 2049 }, () => ({}))).stdout, ' '.repeat(USB_INVENTORY_MAX_BUFFER + 1)]) expect(() => parseWindowsUsbInventory(data)).toThrow()
    expect(parseWindowsUsbInventory('\uFEFF' + windowsOutput().stdout)).toEqual({ source: 'windows-pnp', status: 'ok', nodes: [] })
  })

  it('sanitizes command and parse failures and recovers on the next inventory', async () => {
    const execute = vi.fn<UsbExecutor>().mockRejectedValueOnce(Error('private OS instance ID')).mockResolvedValueOnce({ stdout: 'malformed private output' }).mockResolvedValueOnce(windowsOutput([phone]))
    const provider = createWindows(execute)
    for (let attempt = 0; attempt < 2; attempt++) expect(await provider()).toEqual({ source: 'windows-pnp', status: 'error', nodes: [], message: 'USB inventory is unavailable. Refresh to retry.' })
    expect((await provider()).status).toBe('ok')
  })

  it('enforces deadlines, aborts native execution and clears timers', async () => {
    vi.useFakeTimers()
    const execute = vi.fn<UsbExecutor>().mockImplementation(() => new Promise(() => {}))
    const pending = createWindows(execute, 10)()
    await vi.advanceTimersByTimeAsync(10)
    expect(await pending).toMatchObject({ status: 'error', message: 'USB inventory timed out. Refresh to retry.' })
    expect(execute.mock.calls[0][2].signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels active inventory, ignores late completion and removes abort listeners', async () => {
    vi.useFakeTimers()
    const controller = new AbortController(), remove = vi.spyOn(controller.signal, 'removeEventListener')
    let finish!: (result: { stdout: string }) => void
    const execute = vi.fn<UsbExecutor>().mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const pending = createWindows(execute)(controller.signal)
    controller.abort()
    expect(await pending).toMatchObject({ status: 'error', nodes: [], message: 'USB inventory was cancelled.' })
    expect(execute.mock.calls[0][2].signal.aborted).toBe(true)
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(vi.getTimerCount()).toBe(0)
    finish(windowsOutput([phone])); await Promise.resolve()
    await createWindows(execute)(controller.signal)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it.each([
    { providerTimeout: 10, discoveryTimeout: 100 },
    { providerTimeout: 100, discoveryTimeout: 10 },
  ])('blocks new native work after timeout/cancellation until actual work settles: %j', async ({ providerTimeout, discoveryTimeout }) => {
    vi.useFakeTimers()
    let finish!: (result: { stdout: string }) => void
    const freshId = 'USB\\VID_1111&PID_2222\\NEW_SESSION_DEVICE'
    const execute = vi.fn<UsbExecutor>().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValue(windowsOutput([{ id: freshId, name: 'Newly observed device' }]))
    const provider = createWindows(execute, providerTimeout)
    const service = createUsbDiscovery({ provider, timeoutMs: discoveryTimeout })
    const pending = service.discover()
    await vi.advanceTimersByTimeAsync(10)
    expect(await pending).toMatchObject({ status: 'error', observations: [] })
    expect(execute.mock.calls[0][2].signal.aborted).toBe(true)
    // The service's public timeout has settled; its real provider still owns
    // an unfinished native operation and must not start another process.
    expect(await service.discover()).toMatchObject({ status: 'error', observations: [], message: expect.stringContaining('still finishing') })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    finish(windowsOutput([phone]))
    await vi.advanceTimersByTimeAsync(0)
    const recovered = await service.discover()
    expect(recovered).toMatchObject({ status: 'ok', observations: [{ instanceId: `windows-pnp:${freshId}`, device: { name: 'Newly observed device' } }] })
    expect(JSON.stringify(recovered)).not.toContain('PRIVATE_PHONE_ID')
    expect(execute).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
    service.dispose()
  })

  it('retains the provider guard after explicit cancellation and releases it on late rejection', async () => {
    vi.useFakeTimers()
    let fail!: (reason: Error) => void
    const execute = vi.fn<UsbExecutor>().mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
      .mockResolvedValue(windowsOutput())
    const provider = createWindows(execute), controller = new AbortController()
    const pending = provider(controller.signal)
    controller.abort()
    expect(await pending).toMatchObject({ status: 'error', message: 'USB inventory was cancelled.' })
    expect(await provider()).toMatchObject({ status: 'error', nodes: [], message: expect.stringContaining('still finishing') })
    expect(execute).toHaveBeenCalledTimes(1)
    fail(Error('Late private native error'))
    await vi.advanceTimersByTimeAsync(0)
    expect(await provider()).toEqual({ source: 'windows-pnp', status: 'ok', nodes: [] })
    expect(execute).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears normal completion resources and rejects invalid trusted-main configuration', async () => {
    vi.useFakeTimers()
    const controller = new AbortController(), remove = vi.spyOn(controller.signal, 'removeEventListener')
    await createWindows(async () => windowsOutput())(controller.signal)
    expect(vi.getTimerCount()).toBe(0)
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    for (const timeoutMs of [0, -1, NaN, Infinity, 30001]) expect(() => createUsbInventoryProvider({ timeoutMs })).toThrow(RangeError)
    const execute = vi.fn<UsbExecutor>()
    for (const systemRoot of ['Windows', '\\\\host\\Windows']) expect((await createUsbInventoryProvider({ platform: 'win32', systemRoot, execute })()).status).toBe('error')
    expect(execute).not.toHaveBeenCalled()
  })
})

const linuxRoot = '/sys/bus/usb/devices'
const linuxDevice = '/sys/devices/pci0000:00/0000:00:14.0/usb1/1-2'
const linuxInterface = `${linuxDevice}/1-2:1.0`
function mockLinux() {
  const directories = new Map<string, string[]>([[linuxRoot, ['1-2', '1-2:1.0']], ['/sys/class/tty', ['ttyACM0', 'tty0']]])
  const paths = new Map([[`${linuxRoot}/1-2`, linuxDevice], [`${linuxRoot}/1-2:1.0`, linuxInterface], ['/sys/class/tty/ttyACM0/device', `${linuxInterface}/tty/ttyACM0`]])
  const attributes = new Map<string, string>()
  for (const [key, value] of Object.entries({ idVendor: '04e8\n', idProduct: '6860\n', bcdDevice: '0414\n', bDeviceClass: '00', bDeviceSubClass: '00', bDeviceProtocol: '00', busnum: '1', devnum: '12', product: 'Composite phone', manufacturer: 'Vendor', bNumInterfaces: '2' })) attributes.set(`${linuxRoot}/1-2/${key}`, value)
  for (const [key, value] of Object.entries({ bInterfaceNumber: '0a', bAlternateSetting: '10', bInterfaceClass: '02', bInterfaceSubClass: '02', bInterfaceProtocol: '01', interface: 'CDC function' })) attributes.set(`${linuxRoot}/1-2:1.0/${key}`, value)
  const links = new Map([[`${linuxRoot}/1-2:1.0/driver`, '../../../../../bus/usb/drivers/cdc_acm']])
  const get = <T>(map: Map<string, T>, key: string): T => { if (!map.has(key)) throw Error('Unavailable'); return map.get(key)! }
  const fs = {
    readDirectory: vi.fn<UsbInventoryFileSystem['readDirectory']>().mockImplementation(async path => get(directories, path)),
    readText: vi.fn<UsbInventoryFileSystem['readText']>().mockImplementation(async path => get(attributes, path)),
    realpath: vi.fn<UsbInventoryFileSystem['realpath']>().mockImplementation(async path => get(paths, path)),
    readlink: vi.fn<UsbInventoryFileSystem['readlink']>().mockImplementation(async path => get(links, path)),
  }
  return { fs, directories, paths, attributes }
}

describe('read-only Linux USB sysfs inventory', () => {
  it('reads actual device/interface attributes, driver links and exact tty ancestry without opening /dev or spawning processes', async () => {
    const { fs } = mockLinux(), execute = vi.fn<UsbExecutor>()
    const result = await createUsbInventoryProvider({ platform: 'linux', fs, execute })()
    expect(result).toMatchObject({ source: 'linux-sysfs', status: 'ok', nodes: [
      { id: linuxDevice, kind: 'device', vendorId: '04E8', productId: '6860', revision: '0414', busNumber: 1, deviceAddress: 12, composite: true },
      { id: linuxInterface, parentId: linuxDevice, kind: 'interface', interfaceNumber: 10, alternateSetting: 10, interfaceClass: 2, interfaceSubclass: 2, interfaceProtocol: 1, driver: { name: 'cdc_acm' }, serialPorts: ['/dev/ttyACM0'] },
    ] })
    expect(fs.readText.mock.calls.every(([path]) => path.startsWith(`${linuxRoot}/`))).toBe(true)
    expect(fs.readText.mock.calls.some(([path]) => /serial|descriptors|authorized|configuration/.test(path))).toBe(false)
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps optional metadata absent and reports partial disappearance without inventing a device', async () => {
    const { fs, paths, attributes } = mockLinux()
    attributes.delete(`${linuxRoot}/1-2/manufacturer`)
    expect((await createUsbInventoryProvider({ platform: 'linux', fs })()).nodes[0].manufacturer).toBeUndefined()
    paths.delete(`${linuxRoot}/1-2:1.0`)
    const partial = await createUsbInventoryProvider({ platform: 'linux', fs })()
    expect(partial.status).toBe('partial')
    expect(partial.nodes.map(node => node.kind)).toEqual(['device'])
    attributes.delete(`${linuxRoot}/1-2/idProduct`)
    expect(await createUsbInventoryProvider({ platform: 'linux', fs })()).toMatchObject({ status: 'partial', nodes: [] })
  })

  it('rejects escaped sysfs links, ignores traversal names and bounds attribute reads', async () => {
    const { fs, directories, paths, attributes } = mockLinux()
    directories.set(linuxRoot, ['../secret', '1-2', '1-2:1.0'])
    paths.set(`${linuxRoot}/1-2:1.0`, '/etc/private')
    attributes.set(`${linuxRoot}/1-2/product`, 'x'.repeat(4097))
    const result = await createUsbInventoryProvider({ platform: 'linux', fs })()
    expect(result.status).toBe('partial')
    expect(result.nodes).toHaveLength(1)
    expect(result.nodes[0].name).toBeUndefined()
    expect(fs.realpath.mock.calls.some(([path]) => path.includes('secret'))).toBe(false)
    expect(fs.readText.mock.calls.some(([path]) => path.startsWith('/etc'))).toBe(false)
  })

  it('reports unavailable sysfs and missing tty metadata independently', async () => {
    const { fs, directories } = mockLinux()
    directories.delete('/sys/class/tty')
    expect(await createUsbInventoryProvider({ platform: 'linux', fs })()).toMatchObject({ status: 'partial', nodes: [expect.any(Object), expect.any(Object)] })
    directories.delete(linuxRoot)
    expect(await createUsbInventoryProvider({ platform: 'linux', fs })()).toMatchObject({ status: 'error', nodes: [] })
  })
})

function plist(value: unknown): string {
  const escape = (input: string) => input.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const encode = (input: unknown): string => {
    if (input === null) return '<data>AQID</data>'
    if (Array.isArray(input)) return `<array>${input.map(encode).join('')}</array>`
    if (typeof input === 'object' && input) return `<dict>${Object.entries(input).map(([key, field]) => `<key>${escape(key)}</key>${encode(field)}`).join('')}</dict>`
    if (typeof input === 'number') return `<integer>${input}</integer>`
    if (typeof input === 'boolean') return input ? '<true/>' : '<false/>'
    return `<string>${escape(String(input))}</string>`
  }
  return `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0">${encode(value)}</plist>`
}
const macDevice = {
  IOObjectClass: 'IOUSBHostDevice', IORegistryEntryID: 123, IORegistryEntryName: 'Phone@1', idVendor: 1256, idProduct: 26720,
  bcdDevice: 1044, bDeviceClass: 0, bDeviceSubClass: 0, bDeviceProtocol: 0, 'USB Product Name': 'Phone & device', 'USB Vendor Name': 'Vendor',
  'USB Address': 4, bNumInterfaces: 2, 'USB Serial Number': 'PRIVATE_SERIAL', RawBinary: null, UnusedSignedInteger: -1,
  IORegistryEntryChildren: [{ IOObjectClass: 'IOUSBHostInterface', IORegistryEntryID: 124, IORegistryEntryName: 'Interface', bInterfaceNumber: 1, bAlternateSetting: 0, bInterfaceClass: 2, bInterfaceSubClass: 2, bInterfaceProtocol: 1 }],
}

describe('read-only macOS USB IORegistry inventory', () => {
  it('runs a fixed ioreg command, preserves observed hierarchy and omits serials/unavailable metadata', async () => {
    const execute = vi.fn<UsbExecutor>().mockResolvedValue({ stdout: plist([{ IORegistryEntryChildren: [macDevice], IOObjectClass: 'IORegistryEntry' }]) })
    const result = await createUsbInventoryProvider({ platform: 'darwin', execute })()
    expect(execute).toHaveBeenCalledWith('/usr/sbin/ioreg', ['-a', '-l', '-p', 'IOUSB'], expect.objectContaining({ timeout: USB_INVENTORY_TIMEOUT_MS, maxBuffer: USB_INVENTORY_MAX_BUFFER }))
    expect(result).toMatchObject({ source: 'macos-ioreg', status: 'ok', nodes: [
      { id: 'ioreg:123', kind: 'device', name: 'Phone & device', vendorId: '04E8', productId: '6860', revision: '0414', deviceAddress: 4, composite: true },
      { id: 'ioreg:124', parentId: 'ioreg:123', kind: 'interface', interfaceNumber: 1, interfaceClass: 2, interfaceSubclass: 2, interfaceProtocol: 1 },
    ] })
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_SERIAL|RawBinary/)
    expect(result.nodes[0].busNumber).toBeUndefined()
  })

  it('supports legacy IOUSB classes and 64-bit registry IDs without narrowing or inferring descriptors', () => {
    const result = parseMacUsbInventory(plist([{ IOObjectClass: 'IOUSBDevice', IORegistryEntryID: '18446744073709551615', IORegistryEntryName: 'Legacy USB device' }]))
    expect(result.nodes[0]).toMatchObject({ id: 'ioreg:18446744073709551615', kind: 'device', name: 'Legacy USB device' })
    expect(result.nodes[0].vendorId).toBeUndefined()
    expect(result.nodes[0].deviceClass).toBeUndefined()
  })

  it('rejects malformed registry data, external entities, duplicate dictionary keys and excessive nesting', () => {
    const invalid = [
      '<plist><dict/></plist>',
      '<!DOCTYPE plist [<!ENTITY external SYSTEM "file:///private/data">]><plist><array/></plist>',
      '<plist><array><dict><key>IOObjectClass</key><string>IOUSBHostDevice</string></dict></array></plist>',
      '<plist><array><dict><key>x</key><string>one</string><key>x</key><string>two</string></dict></array></plist>',
      '<plist><array><string>&external;</string></array></plist>',
      '<plist><array><string>&constructor;</string></array></plist>',
      `<plist>${'<array>'.repeat(66)}${'</array>'.repeat(66)}</plist>`,
      ' '.repeat(USB_INVENTORY_MAX_BUFFER + 1),
    ]
    for (const value of invalid) expect(() => parseMacUsbInventory(value)).toThrow()
  })

  it('rejects invalid children and treats unknown registry classes as unavailable descriptor evidence', () => {
    expect(() => parseMacUsbInventory(plist([{ ...macDevice, IORegistryEntryChildren: 'invalid' }]))).toThrow()
    expect(parseMacUsbInventory(plist([{ IOObjectClass: 'OtherClass', idVendor: 1256, idProduct: 26720, IORegistryEntryID: 1 }])).nodes).toEqual([])
  })
})

it('does not execute platform inventory on unsupported operating systems', async () => {
  const execute = vi.fn<UsbExecutor>(), { fs } = mockLinux()
  expect(await createUsbInventoryProvider({ platform: 'freebsd', execute, fs })()).toMatchObject({ status: 'unsupported', nodes: [] })
  expect(execute).not.toHaveBeenCalled()
  expect(fs.readDirectory).not.toHaveBeenCalled()
})
