import { Network } from 'lucide-react'
import { emulatorStateLabels, useExternalEmulator } from './hooks/useExternalEmulator'

export function ExternalEmulatorInspector({ emulator }: { emulator: ReturnType<typeof useExternalEmulator> }) {
  const { snapshot, available, busy } = emulator
  const connected = snapshot.state === 'connected', active = connected || snapshot.state === 'connecting'
  const info = snapshot.info
  const duration = connected ? `${String(Math.floor(emulator.elapsed / 60)).padStart(2, '0')}:${String(emulator.elapsed % 60).padStart(2, '0')}` : '—'
  const rows = [['Device name', info?.name || 'Not queried'], ['Device ID', info?.id || 'Not queried'], ['Connection status', emulatorStateLabels[snapshot.state]], ['Transport', 'Localhost TCP · Python emulator'], ['Endpoint', `127.0.0.1:${snapshot.port}`], ['Firmware', snapshot.version], ['Hardware revision', info?.hardware || 'Not queried'], ['Device state', info?.state || 'Not queried'], ['Session duration', duration], ['Wire bytes', `TX ${snapshot.txBytes} B · RX ${snapshot.rxBytes} B`]]
  return <section className="inspector panel" id="inspector" tabIndex={-1} aria-label="External emulator inspector">
    <div className="panel-header"><div><h2>Device inspector</h2><p>Independent Python process</p></div><span className="pill">EXTERNAL EMULATOR</span></div>
    <div className="inspector-body"><div className="device-title"><span className="large-icon"><Network size={23}/></span><div><h2>{info?.name || 'External Python emulator'}</h2><p>Localhost TCP · explicit connection</p></div></div>
      {!available && <p className="notice" role="status">External emulator communication is unavailable in browser preview. Launch the Electron desktop application and the independent Python emulator.</p>}
      <div className="emulator-configuration"><label>Local port <input aria-label="Emulator port" inputMode="numeric" type="text" maxLength={5} value={emulator.port} disabled={!available || active || busy} aria-invalid={!emulator.validPort} aria-describedby="emulator-port-help" onChange={event => emulator.setPort(event.target.value)}/></label><span id="emulator-port-help">{emulator.validPort ? '127.0.0.1 only · request timeout 2 seconds' : 'Enter a whole port number from 1 to 65535.'}</span></div>
      <div className="details">{rows.map(([label, value]) => <div key={label}><span>{label}</span><strong id={label === 'Connection status' ? 'emulator-status' : label === 'Firmware' ? 'emulator-version' : undefined}>{value}</strong></div>)}</div>
      <div className="actions"><button id="emulator-connect" className="primary" disabled={!available || (active ? snapshot.state === 'disconnecting' : busy || !emulator.validPort)} onClick={() => void (active ? emulator.disconnect() : emulator.connect())}>{active ? 'Disconnect' : snapshot.state === 'lost' || snapshot.state === 'error' ? 'Reconnect' : 'Connect'}</button>{(['PING', 'VERSION', 'INFO'] as const).map(command => <button key={command} data-emulator-action={command} disabled={!available || !connected || busy} onClick={() => void emulator.command(command)}>{command === 'PING' ? 'Ping' : command === 'VERSION' ? 'Read version' : 'Read device information'}</button>)}</div>
      {emulator.error && <p className="notice emulator-error" role="alert">{emulator.error}</p>}
      <p className="notice">Start the Python emulator separately before connecting. Replies come from that process. This connection does not use a physical serial port or USB interface.</p><p className="usb-note">Counters include all TCP bytes and UTF-8 line endings, including quick actions. They reset on each connection attempt. Failed commands are never resent automatically.</p>
    </div>
  </section>
}
