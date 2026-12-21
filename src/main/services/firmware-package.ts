import { open, type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename } from 'node:path'

export const PACKAGE_MAGIC = Buffer.from('PSFWPK01')
export const MAX_FIRMWARE_BYTES = 16 * 1024 * 1024
export interface FirmwareManifest {
  formatVersion: 1; mode: 'development-emulator'; deviceModel: string; hardware: string[]
  firmwareVersion: string; payloadSize: number; sha256: string
  signature: { algorithm: 'none'; keyId: null; value: null }
}
export interface FirmwarePackage { path: string; fileName: string; manifest: FirmwareManifest; manifestBytes: Buffer; payloadOffset: number; packageDigest: string }
const text = (value: unknown, maximum = 128): value is string => typeof value === 'string' && value.length > 0 && value.length <= maximum && !/[\x00-\x1f\x7f]/.test(value)
export function validateFirmwareManifest(value: unknown): FirmwareManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid firmware manifest')
  const m = value as FirmwareManifest
  const keys = ['formatVersion', 'mode', 'deviceModel', 'hardware', 'firmwareVersion', 'payloadSize', 'sha256', 'signature']
  if (Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key)) || m.formatVersion !== 1 || m.mode !== 'development-emulator') throw Error('Only version 1 development emulator packages are supported; production firmware requires trusted signatures')
  if (!text(m.deviceModel) || !Array.isArray(m.hardware) || !m.hardware.length || m.hardware.length > 16 || !m.hardware.every(item => text(item, 32) && /^[A-Za-z0-9._-]+$/.test(item)) || new Set(m.hardware).size !== m.hardware.length) throw Error('Invalid device compatibility metadata')
  if (!text(m.firmwareVersion, 32) || !/^(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})$/.test(m.firmwareVersion) || !Number.isSafeInteger(m.payloadSize) || m.payloadSize < 1 || m.payloadSize > MAX_FIRMWARE_BYTES || typeof m.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.sha256)) throw Error('Invalid firmware size, version or digest')
  if (!m.signature || Object.keys(m.signature).length !== 3 || m.signature.algorithm !== 'none' || m.signature.keyId !== null || m.signature.value !== null) throw Error('Unsupported signature metadata: this isolated development path does not verify production signatures')
  return m
}
export async function readExact(handle: FileHandle, length: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  let offset = 0
  while (offset < length) { const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset); if (!bytesRead) throw Error('Truncated firmware file'); offset += bytesRead }
  return buffer
}
/** Reads a bounded manifest and streams the payload hash; never loads the whole image. */
export async function inspectFirmwarePackage(file: string): Promise<FirmwarePackage> {
  const handle = await open(file, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size < 13 || stat.size > MAX_FIRMWARE_BYTES + 8204) throw Error('Invalid firmware file size or type')
    const header = await readExact(handle, 12, 0)
    if (!header.subarray(0, 8).equals(PACKAGE_MAGIC)) throw Error('Not a PortScope development firmware package')
    const size = header.readUInt32BE(8)
    if (!size || size > 8192) throw Error('Firmware manifest exceeds its bound')
    const manifestBytes = await readExact(handle, size, 12)
    let parsed: unknown
    try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)) } catch { throw Error('Invalid firmware manifest JSON/UTF-8') }
    const manifest = validateFirmwareManifest(parsed), payloadOffset = 12 + size
    if (stat.size !== payloadOffset + manifest.payloadSize) throw Error('Firmware payload length mismatch')
    const payloadHash = createHash('sha256'), packageHash = createHash('sha256').update(header).update(manifestBytes)
    for (let offset = 0; offset < manifest.payloadSize;) {
      const chunk = await readExact(handle, Math.min(65536, manifest.payloadSize - offset), payloadOffset + offset)
      payloadHash.update(chunk); packageHash.update(chunk); offset += chunk.length
    }
    if (payloadHash.digest('hex') !== manifest.sha256) throw Error('Firmware payload integrity verification failed')
    return { path: file, fileName: basename(file), manifest, manifestBytes, payloadOffset, packageDigest: packageHash.digest('hex') }
  } finally { await handle.close() }
}
