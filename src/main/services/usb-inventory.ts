import { execFile } from 'node:child_process'
import { open, readdir, readlink, realpath } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import type { UsbInventory, UsbInventoryNode, UsbInventoryProvider } from './usb-types'

export const USB_INVENTORY_TIMEOUT_MS = 15000
export const USB_INVENTORY_MAX_BUFFER = 4 * 1024 * 1024
const MAX_NODES = 2048
const MAX_TEXT = 4096

export interface UsbExecutionOptions { encoding: 'utf8'; windowsHide: true; timeout: number; maxBuffer: number; signal: AbortSignal }
export type UsbExecutor = (file: string, args: string[], options: UsbExecutionOptions) => Promise<{ stdout: string }>
export interface UsbInventoryFileSystem {
  readDirectory(path: string): Promise<string[]>
  readText(path: string): Promise<string>
  realpath(path: string): Promise<string>
  readlink(path: string): Promise<string>
}
export interface UsbInventoryOptions {
  platform?: NodeJS.Platform
  systemRoot?: string
  sysfsRoot?: string
  timeoutMs?: number
  execute?: UsbExecutor
  fs?: UsbInventoryFileSystem
}

const executeFile: UsbExecutor = (file, args, options) => new Promise((resolve, reject) => {
  // AbortError can reach execFile's callback before the child has actually
  // closed. Keep the native operation active until close, including on abort.
  let result: { error: Error | null; stdout: string } | undefined
  const child = execFile(file, args, options, (error, stdout) => { result = { error, stdout } })
  child.once('close', () => {
    if (!result) reject(Error('Inventory process closed without a result'))
    else if (result.error) reject(result.error)
    else resolve({ stdout: result.stdout })
  })
})
const files: UsbInventoryFileSystem = {
  readDirectory: readdir, realpath, readlink,
  async readText(path) {
    const file = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(MAX_TEXT + 1)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      if (bytesRead > MAX_TEXT) throw Error('Oversized sysfs attribute')
      return buffer.subarray(0, bytesRead).toString('utf8')
    } finally { await file.close() }
  },
}

// Fixed local inventory query. No devices are opened, claimed or configured.
// Parent properties are queried for all present nodes because vendor drivers can
// create children under non-USB enumerators. Only USB ancestry is returned to UI.
const WINDOWS_QUERY = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$Devices = @(Get-PnpDevice -PresentOnly -ErrorAction Stop | Select-Object -First 2049 -Property InstanceId,FriendlyName,Class)
if ($Devices.Count -gt 2048) { throw 'Inventory exceeds bounds' }
$Rows = @{}
foreach ($Device in $Devices) {
  $Rows[$Device.InstanceId] = @{ id = $Device.InstanceId; name = $Device.FriendlyName; osClass = $Device.Class }
}
if ($Devices.Count -gt 0) {
  # The full parent graph is needed even for children under vendor enumerators.
  $Parents = @(Get-PnpDeviceProperty -InstanceId @($Devices.InstanceId) -KeyName 'DEVPKEY_Device_Parent' -ErrorAction SilentlyContinue)
  if ($Parents.Count -eq 0) { throw 'Device topology unavailable' }
  foreach ($Parent in $Parents) {
    if ($Rows.ContainsKey($Parent.InstanceId) -and $Parent.KeyName -eq 'DEVPKEY_Device_Parent') {
      $Rows[$Parent.InstanceId]['parentId'] = $Parent.Data
    }
  }
}
$UsbPhysicalPattern = '^USB\\VID_[0-9A-F]{4}&PID_[0-9A-F]{4}(?:&REV_[0-9A-F]{4})?\\[^\\]+$'
$UsbRoots = @{}
foreach ($Device in $Devices) {
  if ($Device.InstanceId -match $UsbPhysicalPattern) { $UsbRoots[$Device.InstanceId] = $true }
}
$UsbIds = New-Object 'System.Collections.Generic.List[string]'
foreach ($Device in $Devices) {
  $CurrentId = [string]$Device.InstanceId
  $Seen = @{}
  for ($Depth = 0; $Depth -lt 64 -and -not [string]::IsNullOrWhiteSpace($CurrentId); $Depth++) {
    if ($UsbRoots.ContainsKey($CurrentId)) { $UsbIds.Add($Device.InstanceId); break }
    if ($Seen.ContainsKey($CurrentId) -or -not $Rows.ContainsKey($CurrentId)) { break }
    $Seen[$CurrentId] = $true
    $CurrentId = [string]$Rows[$CurrentId]['parentId']
  }
}
$Keys = @('DEVPKEY_Device_HardwareIds','DEVPKEY_Device_CompatibleIds','DEVPKEY_Device_Manufacturer','DEVPKEY_Device_Service','DEVPKEY_Device_DriverDesc','DEVPKEY_Device_DriverProvider','DEVPKEY_Device_DriverVersion','DEVPKEY_Device_DriverInfPath')
$Names = @{ DEVPKEY_Device_HardwareIds='hardwareIds'; DEVPKEY_Device_CompatibleIds='compatibleIds'; DEVPKEY_Device_Manufacturer='manufacturer'; DEVPKEY_Device_Service='service'; DEVPKEY_Device_DriverDesc='driverDescription'; DEVPKEY_Device_DriverProvider='driverProvider'; DEVPKEY_Device_DriverVersion='driverVersion'; DEVPKEY_Device_DriverInfPath='driverInf' }
if ($UsbIds.Count -gt 0) {
  # Optional properties are absent on some devices. Query only proven USB
  # descendants instead of multiplying eight lookups across every OS device.
  $Properties = @(Get-PnpDeviceProperty -InstanceId $UsbIds.ToArray() -KeyName $Keys -ErrorAction SilentlyContinue)
  if ($Properties.Count -eq 0) { throw 'Device properties unavailable' }
  foreach ($Property in $Properties) {
    if ($Rows.ContainsKey($Property.InstanceId) -and $Names.ContainsKey($Property.KeyName)) {
      $Rows[$Property.InstanceId][$Names[$Property.KeyName]] = $Property.Data
    }
  }
}
ConvertTo-Json -InputObject @{ nodes = @($Rows.Values) } -Depth 6 -Compress
`

function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
function text(value: unknown, limit = 256): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_TEXT) return undefined
  return value.trim().replace(/[\x00-\x1f\x7f]/g, '').slice(0, limit) || undefined
}
function identifier(value: unknown): string | undefined { return typeof value === 'string' && value.length <= 2048 && !/[\x00-\x1f]/.test(value) ? value.trim() || undefined : undefined }
function number(value: unknown, max = 255): number | undefined { return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : undefined }
function hex(value: unknown, max = 255): number | undefined { return typeof value === 'string' && /^[\da-f]{1,4}$/i.test(value.trim()) ? number(parseInt(value, 16), max) : undefined }
function decimal(value: unknown, max = 255): number | undefined { return typeof value === 'string' && /^\d{1,10}$/.test(value.trim()) ? number(Number(value), max) : undefined }
function hexId(value: unknown): string | undefined { const parsed = number(value, 65535); return parsed === undefined ? undefined : parsed.toString(16).toUpperCase().padStart(4, '0') }
function list(value: unknown): string[] {
  if (value === undefined || value === null) return []
  const values = Array.isArray(value) ? value : [value]
  if (values.length > 64) throw Error('Oversized metadata list')
  return values.flatMap(value => { const item = identifier(value); return item ? [item] : [] })
}
function parseJson(output: string): unknown {
  if (typeof output !== 'string' || Buffer.byteLength(output) > USB_INVENTORY_MAX_BUFFER) throw Error('Oversized inventory')
  return JSON.parse(output.replace(/^\uFEFF/, '')) as unknown
}
function uniqueToken(values: string[], pattern: RegExp): string | undefined {
  const matches = [...new Set(values.flatMap(value => pattern.exec(value)?.[1]?.toUpperCase() ?? []))]
  return matches.length === 1 ? matches[0] : undefined
}

export function parseWindowsUsbInventory(output: string): UsbInventory {
  const parsed = parseJson(output)
  if (!object(parsed) || !Array.isArray(parsed.nodes) || parsed.nodes.length > MAX_NODES) throw Error('Invalid Windows inventory')
  const rows = new Map<string, Record<string, unknown>>()
  for (const row of parsed.nodes) {
    if (!object(row)) throw Error('Invalid Windows inventory node')
    const id = identifier(row.id)?.toUpperCase()
    if (!id || rows.has(id)) throw Error('Invalid or duplicate Windows inventory identity')
    rows.set(id, row)
  }
  // Function suffixes (MI, MODEM, vendor-specific functions, etc.) do not create
  // physical devices. Exact parent ancestry determines their owning device.
  const physical = new Set([...rows.keys()].filter(id => /^USB\\VID_[\dA-F]{4}&PID_[\dA-F]{4}(?:&REV_[\dA-F]{4})?\\[^\\]+$/.test(id)))
  const nodes: UsbInventoryNode[] = []
  let partial = parsed.partial === true
  for (const [id, row] of rows) {
    const parentId = identifier(row.parentId)?.toUpperCase()
    let ancestor = parentId
    let related = physical.has(id)
    const visited = new Set([id])
    for (let depth = 0; !related && ancestor && depth < 64 && !visited.has(ancestor); depth++) {
      related = physical.has(ancestor); visited.add(ancestor)
      ancestor = identifier(rows.get(ancestor)?.parentId)?.toUpperCase()
    }
    const hardware = [...list(row.hardwareIds), id].filter(value => /^USB\\/i.test(value))
    const compatible = list(row.compatibleIds).filter(value => /^USB\\/i.test(value))
    // Missing ACPI/root/software parents cannot invalidate an unrelated USB scan.
    // An identifiable USB function with broken/cyclic ancestry is incomplete.
    const usbCandidate = !/^USB\\ROOT_HUB(?:\d+)?\\/i.test(id) && [...hardware, ...compatible].some(value => /^USB\\(?:VID_[\dA-F]{4}|CLASS_[\dA-F]{2}|COMPOSITE(?:$|\\))/i.test(value))
    if (!related && usbCandidate) partial = true
    if (!related) continue
    const vendorId = uniqueToken(hardware, /(?:\\|&)VID_([\da-f]{4})(?=&|\\|$)/i)
    const productId = uniqueToken(hardware, /(?:\\|&)PID_([\da-f]{4})(?=&|\\|$)/i)
    const revision = uniqueToken(hardware, /(?:\\|&)REV_([\da-f]{4})(?=&|\\|$)/i)
    const code = uniqueToken(compatible, /^USB\\CLASS_([\da-f]{2})(?=&|$)/i)
    const subclass = uniqueToken(compatible, /&SUBCLASS_([\da-f]{2})(?=&|$)/i)
    const protocol = uniqueToken(compatible, /&PROT_([\da-f]{2})(?=&|$)/i)
    const interfaceNumber = uniqueToken(hardware, /&MI_([\da-f]{2})(?=&|\\|$)/i)
    const kind = physical.has(id) ? 'device' : 'function'
    const driver = { name: text(row.service) ?? text(row.driverDescription), provider: text(row.driverProvider), version: text(row.driverVersion), inf: text(row.driverInf) }
    nodes.push({ id, parentId, kind, name: text(row.name), manufacturer: text(row.manufacturer), vendorId, productId, revision,
      osClass: text(row.osClass), ...(Object.values(driver).some(Boolean) ? { driver } : {}),
      ...(kind === 'device' ? { deviceClass: hex(code), deviceSubclass: hex(subclass), deviceProtocol: hex(protocol), composite: compatible.some(value => /^USB\\COMPOSITE$/i.test(value)) }
        : { interfaceNumber: hex(interfaceNumber), interfaceClass: hex(code), interfaceSubclass: hex(subclass), interfaceProtocol: hex(protocol) }),
    })
  }
  return { source: 'windows-pnp', status: partial ? 'partial' : 'ok', nodes, ...(partial ? { message: 'Some Windows USB topology metadata was unavailable during discovery.' } : {}) }
}

async function linuxInventory(fileSystem: UsbInventoryFileSystem, root: string, signal: AbortSignal): Promise<UsbInventory> {
  const names = await fileSystem.readDirectory(root)
  if (names.length > MAX_NODES) throw Error('Oversized Linux inventory')
  const nodes: UsbInventoryNode[] = []
  let partial = false
  const check = () => { if (signal.aborted) throw Error('Cancelled') }
  const optional = async (path: string) => {
    check()
    try { const value = await fileSystem.readText(path); if (Buffer.byteLength(value) > MAX_TEXT) { partial = true; return undefined } return value.trim() }
    catch { return undefined }
  }
  for (const name of names.sort()) {
    check()
    if (!/^(?:usb\d+|\d+-\d+(?:\.\d+)*(?::\d+\.\d+)?)$/.test(name)) continue
    const path = posix.join(root, name)
    let id: string
    try { id = await fileSystem.realpath(path) } catch { partial = true; continue }
    if (!id.startsWith('/sys/devices/')) { partial = true; continue }
    const isInterface = name.includes(':')
    const keys = isInterface ? ['bInterfaceNumber', 'bAlternateSetting', 'bInterfaceClass', 'bInterfaceSubClass', 'bInterfaceProtocol', 'interface']
      : ['idVendor', 'idProduct', 'bcdDevice', 'bDeviceClass', 'bDeviceSubClass', 'bDeviceProtocol', 'busnum', 'devnum', 'manufacturer', 'product', 'bNumInterfaces']
    const values = Object.fromEntries(await Promise.all(keys.map(async key => [key, await optional(posix.join(path, key))])))
    check()
    const vendorId = hexId(hex(values.idVendor, 65535)), productId = hexId(hex(values.idProduct, 65535))
    if (!isInterface && (!vendorId || !productId)) { partial = true; continue }
    let driverName: string | undefined
    try { driverName = text(posix.basename(await fileSystem.readlink(posix.join(path, 'driver')))) } catch { /* No bound driver is valid inventory data. */ }
    nodes.push({ id, parentId: posix.dirname(id), kind: isInterface ? 'interface' : 'device', ...(driverName ? { driver: { name: driverName } } : {}),
      ...(isInterface ? { interfaceNumber: hex(values.bInterfaceNumber), alternateSetting: decimal(values.bAlternateSetting), interfaceClass: hex(values.bInterfaceClass), interfaceSubclass: hex(values.bInterfaceSubClass), interfaceProtocol: hex(values.bInterfaceProtocol), name: text(values.interface) }
        : { vendorId, productId, revision: hexId(hex(values.bcdDevice, 65535)), name: text(values.product), manufacturer: text(values.manufacturer),
          deviceClass: hex(values.bDeviceClass), deviceSubclass: hex(values.bDeviceSubClass), deviceProtocol: hex(values.bDeviceProtocol), busNumber: decimal(values.busnum, 0xffffffff), deviceAddress: decimal(values.devnum, 127),
          ...(decimal(values.bNumInterfaces) !== undefined ? { composite: Number(values.bNumInterfaces) > 1 } : {}),
        }),
    })
  }
  // Resolving tty ancestry reads sysfs links only; /dev nodes are never opened.
  try {
    check()
    const ttys = await fileSystem.readDirectory('/sys/class/tty')
    if (ttys.length > MAX_NODES) throw Error('Oversized tty inventory')
    for (const tty of ttys) {
      check()
      if (!/^[\w.-]{1,128}$/.test(tty)) continue
      try {
        const target = await fileSystem.realpath(posix.join('/sys/class/tty', tty, 'device'))
        const owner = nodes.filter(node => target === node.id || target.startsWith(`${node.id}/`)).sort((a, b) => b.id.length - a.id.length)[0]
        if (owner) owner.serialPorts = [...(owner.serialPorts ?? []), `/dev/${tty}`]
      } catch { /* Non-device tty entries and devices removed mid-scan are normal. */ }
    }
  } catch { if (signal.aborted) throw Error('Cancelled'); partial = true }
  check()
  return { source: 'linux-sysfs', status: partial ? 'partial' : 'ok', nodes, ...(partial ? { message: 'Some Linux USB metadata was unavailable during discovery.' } : {}) }
}

/** Bounded plist subset reader. No DTD resolution, external entities or data decoding. */
function readPlist(xml: string): unknown {
  if (typeof xml !== 'string' || Buffer.byteLength(xml) > USB_INVENTORY_MAX_BUFFER) throw Error('Oversized registry inventory')
  let source = xml.replace(/^\uFEFF/, '').replace(/^\s*<\?xml[^?]*\?>/, '').trimStart()
  source = source.replace(/^<!DOCTYPE plist PUBLIC "-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN" "http:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd">\s*/, '')
  if (source.includes('<!')) throw Error('Unsupported plist declaration')
  let offset = 0, count = 0
  const whitespace = () => { while (/\s/.test(source[offset] ?? '') && offset < source.length) offset++ }
  const consume = (tag: string) => { whitespace(); if (!source.startsWith(tag, offset)) throw Error('Invalid plist structure'); offset += tag.length }
  const decode = (value: string) => value.replace(/&([^;]*);/g, (_all, entity: string) => {
    const standard: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    if (Object.hasOwn(standard, entity)) return standard[entity]
    const code = /^#x[\da-f]+$/i.test(entity) ? parseInt(entity.slice(2), 16) : /^#\d+$/.test(entity) ? Number(entity.slice(1)) : NaN
    if (!Number.isInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw Error('Invalid plist entity')
    return String.fromCodePoint(code)
  })
  const read = (depth: number): unknown => {
    if (depth > 64 || ++count > 50000) throw Error('Excessive plist nesting')
    whitespace()
    const match = /^<(dict|array|string|key|integer|real|data|date|true|false)(\s*\/?)>/.exec(source.slice(offset))
    if (!match) throw Error('Invalid plist value')
    offset += match[0].length
    const tag = match[1], empty = match[2].trim() === '/'
    if (tag === 'true' || tag === 'false') { if (!empty) consume(`</${tag}>`); return tag === 'true' }
    if (tag === 'array' || tag === 'dict') {
      const values: unknown[] = [], record: Record<string, unknown> = Object.create(null) as Record<string, unknown>
      if (!empty) {
        whitespace()
        while (!source.startsWith(`</${tag}>`, offset)) {
          if (tag === 'array') values.push(read(depth + 1))
          else {
            if (!source.startsWith('<key', offset)) throw Error('Missing plist key')
            const key = read(depth + 1)
            if (typeof key !== 'string' || Object.hasOwn(record, key)) throw Error('Invalid plist key')
            record[key] = read(depth + 1)
          }
          whitespace()
        }
        consume(`</${tag}>`)
      }
      return tag === 'array' ? values : record
    }
    const end = empty ? offset : source.indexOf(`</${tag}>`, offset)
    if (end < 0) throw Error('Unterminated plist value')
    const raw = source.slice(offset, end)
    if (raw.includes('<')) throw Error('Invalid plist scalar')
    offset = empty ? offset : end + tag.length + 3
    if (tag === 'data' || tag === 'date') return null
    if (tag === 'integer') { if (!/^(?:-?\d+|0x[\da-f]+)$/i.test(raw)) throw Error('Invalid plist integer'); const value = Number(raw); return Number.isSafeInteger(value) ? value : raw }
    if (tag === 'real') { const value = Number(raw); if (!Number.isFinite(value)) throw Error('Invalid plist number'); return value }
    return decode(raw)
  }
  whitespace()
  const start = /^<plist(?:\s+version="1\.0")?>/.exec(source.slice(offset))
  if (!start) throw Error('Invalid plist root')
  offset += start[0].length
  const value = read(0)
  consume('</plist>'); whitespace()
  if (offset !== source.length) throw Error('Trailing plist data')
  return value
}

export function parseMacUsbInventory(xml: string): UsbInventory {
  const registry = readPlist(xml)
  if (!Array.isArray(registry)) throw Error('Invalid registry root')
  const nodes: UsbInventoryNode[] = []
  const visit = (values: unknown[], parentId?: string, depth = 0) => {
    if (depth > 64) throw Error('Excessive registry nesting')
    for (const value of values) {
      if (!object(value)) throw Error('Invalid registry entry')
      let nextParent = parentId
      const type = text(value.IOObjectClass) ?? text(value.IOClass) ?? ''
      const isInterface = /^(?:IOUSBHostInterface|IOUSBInterface)$/.test(type)
      const isDevice = /^(?:IOUSBHostDevice|IOUSBDevice)$/.test(type)
      if (isInterface || isDevice) {
        const registryId = typeof value.IORegistryEntryID === 'number' && Number.isSafeInteger(value.IORegistryEntryID) ? String(value.IORegistryEntryID) : identifier(value.IORegistryEntryID)
        if (!registryId) throw Error('Missing registry identity')
        const id = `ioreg:${registryId}`
        if (nodes.length >= MAX_NODES) throw Error('Oversized registry inventory')
        nodes.push({ id, parentId, kind: isInterface ? 'interface' : 'device', name: text(value['USB Product Name']) ?? text(value.IORegistryEntryName),
          ...(isInterface ? { interfaceNumber: number(value.bInterfaceNumber), alternateSetting: number(value.bAlternateSetting), interfaceClass: number(value.bInterfaceClass), interfaceSubclass: number(value.bInterfaceSubClass), interfaceProtocol: number(value.bInterfaceProtocol) }
            : { vendorId: hexId(value.idVendor), productId: hexId(value.idProduct), revision: hexId(value.bcdDevice), manufacturer: text(value['USB Vendor Name']),
              deviceClass: number(value.bDeviceClass), deviceSubclass: number(value.bDeviceSubClass), deviceProtocol: number(value.bDeviceProtocol), deviceAddress: number(value['USB Address'], 127),
              ...(number(value.bNumInterfaces) !== undefined ? { composite: Number(value.bNumInterfaces) > 1 } : {}),
            }),
        })
        nextParent = id
      }
      if (value.IORegistryEntryChildren !== undefined) {
        if (!Array.isArray(value.IORegistryEntryChildren)) throw Error('Invalid registry children')
        visit(value.IORegistryEntryChildren, nextParent, depth + 1)
      }
    }
  }
  visit(registry)
  return { source: 'macos-ioreg', status: 'ok', nodes }
}

/** Native OS inventory only; injected executors/filesystems enable hardware-free tests. */
export function createUsbInventoryProvider(options: UsbInventoryOptions = {}): UsbInventoryProvider {
  const platform = options.platform ?? process.platform
  const source = platform === 'win32' ? 'windows-pnp' : platform === 'darwin' ? 'macos-ioreg' : 'linux-sysfs'
  const execute = options.execute ?? executeFile, fileSystem = options.fs ?? files
  const timeoutMs = options.timeoutMs ?? USB_INVENTORY_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw RangeError('USB inventory timeout must be between 1 and 30000 milliseconds.')
  let active = false
  return async signal => {
    if (!['win32', 'linux', 'darwin'].includes(platform)) return { source, status: 'unsupported', nodes: [], message: 'USB inventory is unavailable on this operating system.' }
    if (active) return { source, status: 'error', nodes: [], message: 'Previous USB inventory is still finishing. Refresh to retry.' }
    const controller = new AbortController()
    let timedOut = false, reject!: (reason: Error) => void
    const cancellation = new Promise<never>((_, rejectPromise) => { reject = rejectPromise })
    const cancel = () => { controller.abort(); reject(Error('Cancelled')) }
    signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(() => { timedOut = true; cancel() }, timeoutMs)
    const executionOptions: UsbExecutionOptions = { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: USB_INVENTORY_MAX_BUFFER, signal: controller.signal }
    const work = async (): Promise<UsbInventory> => {
      if (controller.signal.aborted) throw Error('Cancelled')
      if (platform === 'win32') {
        const systemRoot = options.systemRoot ?? process.env.SystemRoot ?? 'C:\\Windows'
        if (!/^[a-z]:[\\/]/i.test(systemRoot) || !win32.isAbsolute(systemRoot)) throw Error('Invalid system root')
        const result = await execute(win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_QUERY, 'utf16le').toString('base64')], executionOptions)
        return parseWindowsUsbInventory(result.stdout)
      }
      if (platform === 'darwin') return parseMacUsbInventory((await execute('/usr/sbin/ioreg', ['-a', '-l', '-p', 'IOUSB'], executionOptions)).stdout)
      return linuxInventory(fileSystem, options.sysfsRoot ?? '/sys/bus/usb/devices', controller.signal)
    }
    try {
      if (signal?.aborted) cancel()
      active = true
      // Returning a timeout does not prove native execution or a sysfs read
      // has stopped. Reject retries until that exact underlying work settles.
      const inventory = work().finally(() => { active = false })
      return await Promise.race([inventory, cancellation])
    } catch {
      return { source, status: 'error', nodes: [], message: timedOut ? 'USB inventory timed out. Refresh to retry.' : signal?.aborted ? 'USB inventory was cancelled.' : 'USB inventory is unavailable. Refresh to retry.' }
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel) }
  }
}
