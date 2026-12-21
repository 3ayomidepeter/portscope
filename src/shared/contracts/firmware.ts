/** Development emulator transfer only. This API cannot select a physical device or file path. */
export type FirmwareState = 'idle' | 'ready' | 'connecting' | 'transferring' | 'verifying' | 'completed' | 'cancelled' | 'interrupted' | 'error'

export interface FirmwarePackageInfo {
  fileName: string
  formatVersion: number
  deviceModel: string
  hardware: string[]
  firmwareVersion: string
  payloadSize: number
  sha256: string
  packageDigest: string
  integrity: 'verified'
  signature: 'unsigned-development'
}

export interface FirmwareDeviceInfo {
  deviceId: string
  deviceModel: string
  hardwareRevision: string
  firmwareVersion: string
}

export interface FirmwareSnapshot {
  revision: number
  enabled: boolean
  state: FirmwareState
  package?: FirmwarePackageInfo
  device?: FirmwareDeviceInfo
  compatibility?: string
  confirmedBytes: number
  totalBytes: number
  txBytes: number
  rxBytes: number
  bytesPerSecond: number
  etaSeconds: number | null
  /** Confirmed payload progress, expressed as a percentage from 0 to 100. */
  progress: number
  canResume: boolean
  error?: string
  events: { time: string; message: string }[]
}

export interface FirmwareAPI {
  status(): Promise<FirmwareSnapshot>
  selectPackage(): Promise<FirmwareSnapshot>
  start(options: { chunkSize: number }): Promise<FirmwareSnapshot>
  resume(): Promise<FirmwareSnapshot>
  cancel(): Promise<FirmwareSnapshot>
  onState(listener: (snapshot: FirmwareSnapshot) => void): () => void
}
