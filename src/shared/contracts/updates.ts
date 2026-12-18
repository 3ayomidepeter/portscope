export type UpdateState = 'idle' | 'checking' | 'available' | 'up-to-date' | 'downloading' | 'downloaded' | 'ready' | 'error' | 'unsupported' | 'disabled'
export type UpdateScenario = 'none' | 'available' | 'network-error' | 'interrupted' | 'verification-error'
export type UpdateErrorCode = 'network' | 'metadata' | 'integrity' | 'signature' | 'cancelled' | null
export interface UpdateSnapshot {
  state: UpdateState
  version: string
  availableVersion: string | null
  platform: string
  arch: string
  simulated: boolean
  lastCheck: string | null
  progress: number
  releaseNotes: string
  message: string
  automaticChecks: boolean
  errorCode: UpdateErrorCode
  canCheck: boolean
  canDownload: boolean
  canCancel: boolean
  canInstall: boolean
}
export interface UpdateAPI {
  status(): Promise<UpdateSnapshot>
  check(scenario?: UpdateScenario): Promise<UpdateSnapshot>
  download(): Promise<UpdateSnapshot>
  cancelDownload(): Promise<UpdateSnapshot>
  install(confirm: boolean): Promise<UpdateSnapshot>
  setAutomaticChecks(enabled: boolean): Promise<UpdateSnapshot>
}
