import { useState } from 'react'
import { FileUp, RotateCcw, Square } from 'lucide-react'
import type { ExternalEmulatorSnapshot } from '../../shared/contracts/emulator'
import type { FirmwareState } from '../../shared/contracts/firmware'
import type { useFirmware } from './hooks/useFirmware'

const labels: Record<FirmwareState, string> = {
  idle: 'Select a development package', ready: 'Ready to transfer', connecting: 'Checking emulator',
  transferring: 'Transferring', verifying: 'Verifying complete payload', completed: 'Emulated firmware activated',
  cancelled: 'Transfer cancelled', interrupted: 'Transfer interrupted', error: 'Transfer rejected or failed',
}
const number = (value: number) => Math.max(0, Math.floor(value)).toLocaleString()

export function FirmwareUpdates({ firmware, emulator, showEmulator }: {
  firmware: ReturnType<typeof useFirmware>
  emulator: ExternalEmulatorSnapshot
  showEmulator: () => void
}) {
  const [chunkSize, setChunkSize] = useState(4096)
  const { snapshot, busy, cancelling, error } = firmware
  if (!snapshot?.enabled) return null
  const active = ['connecting', 'transferring', 'verifying'].includes(snapshot.state)
  const connected = emulator.state === 'connected'
  const locked = busy || active || cancelling
  const pkg = snapshot.package, device = snapshot.device
  const progress = Math.max(0, Math.min(100, snapshot.progress))
  const canStart = Boolean(pkg && connected && !locked && !snapshot.canResume && snapshot.state !== 'completed')
  const recovery = ['interrupted', 'cancelled', 'error'].includes(snapshot.state) || snapshot.canResume
  const deviceRows = [
    ['Device', connected ? emulator.info?.name || 'Not queried' : 'Not connected'],
    ['Device ID', connected ? emulator.info?.id || 'Not queried' : 'Not connected'],
    ['Last queried firmware', connected ? emulator.version || 'Not queried' : 'Not connected'],
    ['Hardware revision', connected ? emulator.info?.hardware || 'Not queried' : 'Not connected'],
    ['Text session', connected ? `Connected · 127.0.0.1:${emulator.port}` : 'Disconnected'],
    ['Transfer target', 'Independent Python emulator · localhost TCP'],
  ]
  return <section className="panel firmware-updates" id="firmware" tabIndex={-1} aria-label="Firmware updates">
    <header className="update-heading"><div><h1>Firmware updates</h1><h2>Inert binary transfer and recovery</h2></div><span className="pill">DEVELOPMENT EMULATOR MODE</span></header>
    <p className="notice">Unsigned test packages only. Payloads are stored as inert data and never executed. Physical serial and USB devices remain read-only. SHA-256 checks integrity; it does not authenticate a publisher.</p>
    <div className="firmware-grid">
      <div><section aria-label="Connected emulator"><h3>Current external session</h3><dl className="usb-metadata">{deviceRows.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl><button className="button" onClick={showEmulator}>Open emulator connection</button></section>
        {device && <section className="firmware-events" aria-label="Last verified firmware target"><h3>Last verified firmware target</h3><p className="usb-note">Reported by the firmware handshake; this target may belong to a previous connection.</p><dl className="usb-metadata"><div><dt>Device model</dt><dd>{device.deviceModel}</dd></div><div><dt>Device ID</dt><dd>{device.deviceId}</dd></div><div><dt>Firmware</dt><dd>{device.firmwareVersion}</dd></div><div><dt>Hardware revision</dt><dd>{device.hardwareRevision}</dd></div></dl></section>}
      </div>
      <section aria-label="Firmware package"><div className="firmware-section-heading"><h3>Package</h3><button className="button" disabled={locked} onClick={() => void firmware.selectPackage()}><FileUp size={14}/> Choose firmware file</button></div>
        {pkg ? <><dl className="usb-metadata"><div><dt>File</dt><dd>{pkg.fileName}</dd></div><div><dt>Format version</dt><dd>{pkg.formatVersion}</dd></div><div><dt>Device model</dt><dd>{pkg.deviceModel}</dd></div><div><dt>Hardware compatibility</dt><dd>{pkg.hardware.join(', ')}</dd></div><div><dt>Target firmware</dt><dd>{pkg.firmwareVersion}</dd></div><div><dt>Binary payload</dt><dd>{number(pkg.payloadSize)} bytes</dd></div><div><dt>Integrity</dt><dd>SHA-256 verified</dd></div><div><dt>Signature</dt><dd>Unsigned development fixture</dd></div></dl><details className="firmware-digests"><summary>Verified package digests</summary><dl><dt>Payload SHA-256</dt><dd>{pkg.sha256}</dd><dt>Package SHA-256</dt><dd>{pkg.packageDigest}</dd></dl></details></> : <p className="usb-empty">Choose a generated development firmware package. Main validates its format, size and payload digest before transfer.</p>}
        <p className="usb-note">Compatibility: {snapshot.compatibility || 'Verified by the emulator before binary data is accepted.'}</p>
      </section>
    </div>
    <section className="firmware-transfer" aria-label="Firmware transfer">
      <div className="firmware-section-heading"><h3 role="status">{labels[snapshot.state]}</h3><label>New transfer chunk size <select aria-label="Firmware chunk size" value={chunkSize} disabled={locked || snapshot.canResume} aria-describedby={snapshot.canResume ? 'firmware-resume-chunk-help' : undefined} onChange={event => setChunkSize(Number(event.target.value))}>{[256, 1024, 4096, 16384, 65536].map(size => <option key={size} value={size}>{number(size)} bytes</option>)}</select></label></div>
      {snapshot.canResume && <p id="firmware-resume-chunk-help" className="usb-note">Resume preserves the chunk size recorded in the checkpoint. The disabled new-transfer selection is not used for recovery.</p>}
      <div className="update-progress"><label htmlFor="firmware-progress">Confirmed payload <span>{progress.toFixed(1)}%</span></label><progress id="firmware-progress" value={progress} max="100"/></div>
      <dl className="firmware-metrics"><div><dt>Confirmed bytes</dt><dd>{number(snapshot.confirmedBytes)} / {number(snapshot.totalBytes)} B</dd></div><div><dt>Transfer speed</dt><dd>{number(snapshot.bytesPerSecond)} B/s</dd></div><div><dt>Estimated remaining</dt><dd>{snapshot.etaSeconds === null ? 'Unavailable' : `${Math.ceil(snapshot.etaSeconds)} s`}</dd></div><div><dt>Transfer wire bytes</dt><dd>TX {number(snapshot.txBytes)} B · RX {number(snapshot.rxBytes)} B</dd></div></dl>
      <div className="update-actions"><button className="button primary" disabled={!canStart} onClick={() => void firmware.start(chunkSize)}>Transfer to emulator</button><button className="button" disabled={!pkg || !snapshot.canResume || !connected || locked} onClick={() => void firmware.resume()}><RotateCcw size={14}/> Resume confirmed checkpoint</button><button className="button" disabled={!active || cancelling} onClick={() => void firmware.cancel()}><Square size={13}/>{cancelling ? 'Cancelling…' : 'Cancel transfer'}</button></div>
      {!connected && <p className="usb-note">Connect the external Python emulator before starting or resuming a transfer.</p>}
      {(error || snapshot.error) && <p className="update-error" role="alert">{error || snapshot.error}</p>}
      {snapshot.state === 'completed' && <p className="notice firmware-complete" role="status">Payload verification and simulated activation completed for the last firmware target. That emulator reports firmware {device?.firmwareVersion || pkg?.firmwareVersion}. Connect to that target and read VERSION in the terminal to independently confirm it.</p>}
      {recovery && <p className="notice" role="status">Recovery: restart the same emulator with the same persistent state directory, reconnect, and select the original firmware package if needed. Resume checks device identity, package digest and the confirmed checkpoint. Incomplete or rejected payloads preserve the previous active firmware. If activation succeeded but its acknowledgement was lost, Resume reconciles the verified device state.</p>}
    </section>
    <section className="firmware-events" aria-label="Firmware event history"><h3>Update events <span>Latest 100 · local only</span></h3><div role="log" aria-label="Firmware events">{snapshot.events.length ? snapshot.events.map((event, index) => <div className="firmware-event" key={`${event.time}:${index}`}><time dateTime={event.time}>{new Date(event.time).toLocaleTimeString()}</time><span>{event.message}</span></div>) : <p className="usb-empty">No firmware transfer events yet.</p>}</div></section>
  </section>
}
