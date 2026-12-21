import { execFile } from 'node:child_process'
import { win32 } from 'node:path'

/** Whitelisted CIM evidence. PNP identifiers are normalized in main, never logged. */
export interface CimRow {
  DeviceID?: string
  AttachedTo?: string
  Name?: string
  Manufacturer?: string
  PNPDeviceID?: string
  Status?: string
  /** Optional OS capability evidence, used only by main-process identity matching. */
  UniqueId?: boolean
}
export type CimClassOutcome = { ok: true; devices: CimRow[] } | {
  ok: false; error: { code: 'query-failed'; message: string }
}
export interface WindowsCimResult { serialPorts: CimClassOutcome; modems: CimClassOutcome }
export type WindowsCimErrorCode = 'unavailable' | 'timeout' | 'aborted' | 'invalid-output'
export class WindowsCimError extends Error {
  constructor(readonly code: WindowsCimErrorCode, message: string) {
    super(message)
    this.name = 'WindowsCimError'
  }
}

export const CIM_TIMEOUT_MS = 15_000
export const CIM_MAX_BUFFER = 1024 * 1024
const MAX_DEVICES = 4096
const MAX_FIELD_LENGTH = 2048

// No renderer data, computer names, shell substitutions or configurable commands.
// A failure in one WMI class must not discard the other class's successful data.
const QUERY = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Read-DeviceClass([string] $ClassName, [string[]] $Fields) {
  try {
    $Devices = @(Get-CimInstance -ClassName $ClassName -OperationTimeoutSec 5 -ErrorAction Stop | Select-Object -Property $Fields)
    return @{ ok = $true; devices = $Devices }
  } catch {
    return @{ ok = $false }
  }
}
$Result = @{
  serialPorts = Read-DeviceClass 'Win32_SerialPort' @('DeviceID', 'Name', 'Manufacturer', 'PNPDeviceID', 'Status')
  modems = Read-DeviceClass 'Win32_POTSModem' @('AttachedTo', 'Name', 'Manufacturer', 'PNPDeviceID', 'Status')
}
# Read identity capabilities in the same bounded process. This optional metadata
# failure must not invalidate either enumeration provider. No configuration writes.
$Rows = @($Result.serialPorts.devices) + @($Result.modems.devices)
$Ids = @($Rows | Where-Object { $_.PNPDeviceID } | Select-Object -ExpandProperty PNPDeviceID -Unique | Select-Object -First 256)
if ($Ids.Count -gt 0) {
  try {
    $Capabilities = @{}
    Get-PnpDeviceProperty -InstanceId $Ids -KeyName 'DEVPKEY_Device_Capabilities' -ErrorAction Stop | ForEach-Object { $Capabilities[$_.InstanceId] = $_.Data }
    foreach ($Row in $Rows) {
      if ($Row.PNPDeviceID -and $Capabilities.ContainsKey($Row.PNPDeviceID)) {
        $Row | Add-Member -NotePropertyName UniqueId -NotePropertyValue (([uint32]$Capabilities[$Row.PNPDeviceID] -band 0x10) -ne 0)
      }
    }
  } catch { }
}
ConvertTo-Json -InputObject $Result -Depth 5 -Compress
`

export interface CimExecutionOptions {
  encoding: 'utf8'
  windowsHide: true
  timeout: number
  maxBuffer: number
  signal: AbortSignal
}
export type CimExecutor = (file: string, args: string[], options: CimExecutionOptions) => Promise<{ stdout: string; stderr?: string }>
export interface WindowsCimOptions {
  platform?: NodeJS.Platform
  systemRoot?: string
  timeoutMs?: number
  execute?: CimExecutor
}

const executeFile: CimExecutor = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, options, (error, stdout, stderr) => {
    if (error) reject(error)
    else resolve({ stdout, stderr })
  })
})

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readClass(value: unknown, name: string): CimClassOutcome {
  if (!record(value) || typeof value.ok !== 'boolean') throw new WindowsCimError('invalid-output', 'Windows device discovery returned invalid data.')
  if (!value.ok) return { ok: false, error: { code: 'query-failed', message: `${name} discovery is unavailable.` } }
  // PowerShell can serialize a single pipeline result as an object. Accept that
  // shape as well as arrays; a missing devices field is not a successful scan.
  const rows = value.devices === null ? [] : Array.isArray(value.devices) ? value.devices : record(value.devices) ? [value.devices] : undefined
  if (!rows || rows.length > MAX_DEVICES) throw new WindowsCimError('invalid-output', 'Windows device discovery returned invalid data.')
  const devices = rows.map((row): CimRow => {
    if (!record(row)) throw new WindowsCimError('invalid-output', 'Windows device discovery returned invalid data.')
    const result: CimRow = {}
    for (const field of ['DeviceID', 'AttachedTo', 'Name', 'Manufacturer', 'PNPDeviceID', 'Status'] as const) {
      const content = row[field]
      if (typeof content === 'string' && content.trim()) {
        if (content.length > MAX_FIELD_LENGTH) throw new WindowsCimError('invalid-output', 'Windows device discovery returned invalid data.')
        result[field] = content.trim()
      }
    }
    if (typeof row.UniqueId === 'boolean') result.UniqueId = row.UniqueId
    return result
  })
  return { ok: true, devices }
}

function parseOutput(stdout: string): WindowsCimResult {
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout, 'utf8') > CIM_MAX_BUFFER) throw new WindowsCimError('invalid-output', 'Windows device discovery returned excessive data.')
  let result: unknown
  try { result = JSON.parse(stdout.replace(/^\uFEFF/, '').trim()) }
  catch { throw new WindowsCimError('invalid-output', 'Windows device discovery returned invalid JSON.') }
  if (!record(result)) throw new WindowsCimError('invalid-output', 'Windows device discovery returned invalid data.')
  return { serialPorts: readClass(result.serialPorts, 'Windows serial-port'), modems: readClass(result.modems, 'Windows modem') }
}

/** Read-only discovery with a fixed PowerShell script; no port opening or command interpolation. */
export function createWindowsCimProvider(options: WindowsCimOptions = {}) {
  const platform = options.platform ?? process.platform
  const execute = options.execute ?? executeFile
  const timeoutMs = options.timeoutMs ?? CIM_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new RangeError('CIM timeout must be between 1 and 30000 milliseconds.')
  return async (signal?: AbortSignal): Promise<WindowsCimResult> => {
    if (platform !== 'win32') return { serialPorts: { ok: true, devices: [] }, modems: { ok: true, devices: [] } }
    if (signal?.aborted) throw new WindowsCimError('aborted', 'Windows device discovery was cancelled.')
    const systemRoot = options.systemRoot ?? process.env.SystemRoot ?? 'C:\\Windows'
    // Require a local absolute Windows root; never resolve PowerShell via PATH.
    if (!/^[A-Za-z]:[\\/]/.test(systemRoot) || !win32.isAbsolute(systemRoot)) throw new WindowsCimError('unavailable', 'The Windows system directory is unavailable.')
    const file = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(QUERY, 'utf16le').toString('base64')]
    const controller = new AbortController()
    let timedOut = false
    let rejectCancellation!: (error: WindowsCimError) => void
    const cancellation = new Promise<never>((_, reject) => { rejectCancellation = reject })
    const cancel = () => {
      rejectCancellation(new WindowsCimError(timedOut ? 'timeout' : 'aborted', timedOut ? 'Windows device discovery timed out.' : 'Windows device discovery was cancelled.'))
      controller.abort()
    }
    signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(() => { timedOut = true; cancel() }, timeoutMs)
    try {
      const result = await Promise.race([
        execute(file, args, { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: CIM_MAX_BUFFER, signal: controller.signal }),
        cancellation,
      ])
      return parseOutput(result.stdout)
    } catch (error) {
      if (error instanceof WindowsCimError) throw error
      const code = record(error) ? error.code : undefined
      if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new WindowsCimError('invalid-output', 'Windows device discovery returned excessive data.')
      if (timedOut || (record(error) && error.killed === true)) throw new WindowsCimError('timeout', 'Windows device discovery timed out.')
      if (signal?.aborted || code === 'ABORT_ERR') throw new WindowsCimError('aborted', 'Windows device discovery was cancelled.')
      throw new WindowsCimError('unavailable', 'Windows device discovery could not run.')
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }
  }
}
