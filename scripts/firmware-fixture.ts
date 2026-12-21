import { execFile } from 'node:child_process'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { promisify } from 'node:util'
import { pythonExecutable } from './python-emulator.cjs'

/** Real generated binary packages; no payload or Python response is mocked. */
export async function generateFirmwareFixtures(directory: string, size = 262144) {
  await mkdir(directory, { recursive: true })
  await promisify(execFile)(pythonExecutable(), ['-m', 'portscope_emulator.firmware_fixtures', '--output', directory, '--size', String(size)], {
    cwd: resolve('emulator'), windowsHide: true, timeout: 15000,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
  })
  return { original: join(directory, 'firmware-1.0.0.psfw'), next: join(directory, 'firmware-1.1.0.psfw'), later: join(directory, 'firmware-1.2.0.psfw'),
    corrupted: join(directory, 'firmware-corrupted.psfw'), incompatible: join(directory, 'firmware-incompatible.psfw') }
}

export async function sourceFirmwarePayload(file: string) {
  const bytes = await readFile(file)
  if (bytes.toString('ascii', 0, 8) !== 'PSFWPK01') throw Error('Invalid generated fixture header')
  return bytes.subarray(12 + bytes.readUInt32BE(8))
}
