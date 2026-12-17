import { useState } from 'react'
import { validateConfig, type ConnectionConfig } from '../../shared/contracts/transport'
import type { PortInfo } from '../../shared/contracts'
export function SerialConfiguration({ ports, path }: { ports: PortInfo[]; path: string }) {
  const [config, setConfig] = useState<ConnectionConfig>({ path, baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs: 3000 })
  const current = { ...config, path: config.path || path }
  const errors = validateConfig(current)
  function update<K extends keyof ConnectionConfig>(key: K, value: ConnectionConfig[K]) { setConfig(old => ({ ...old, [key]: value })) }
  return <fieldset className="serial-config"><legend>Serial configuration · physical communication disabled</legend>
    <label>Port<select aria-label="Serial port" value={current.path} onChange={e => update('path', e.target.value)}>{ports.map(port => <option key={port.path} value={port.path}>{port.path}</option>)}</select></label>
    <label>Baud rate<input aria-label="Baud rate" type="number" list="baud-options" value={config.baudRate} onChange={e => update('baudRate', Number(e.target.value))}/><datalist id="baud-options">{[9600,19200,38400,57600,115200,230400].map(rate => <option key={rate} value={rate}/>)}</datalist></label>
    <label>Data bits<select aria-label="Data bits" value={config.dataBits} onChange={e => update('dataBits', Number(e.target.value) as ConnectionConfig['dataBits'])}>{[5,6,7,8].map(value => <option key={value}>{value}</option>)}</select></label>
    <label>Stop bits<select aria-label="Stop bits" value={config.stopBits} onChange={e => update('stopBits', Number(e.target.value) as ConnectionConfig['stopBits'])}>{[1,2].map(value => <option key={value}>{value}</option>)}</select></label>
    <label>Parity<select aria-label="Parity" value={config.parity} onChange={e => update('parity', e.target.value as ConnectionConfig['parity'])}>{['none','even','odd','mark','space'].map(value => <option key={value}>{value}</option>)}</select></label>
    <label>Flow control<select aria-label="Flow control" value={config.flowControl} onChange={e => update('flowControl', e.target.value as ConnectionConfig['flowControl'])}>{['none','rtscts','xonxoff'].map(value => <option key={value}>{value}</option>)}</select></label>
    <label>Line ending<select aria-label="Line ending" value={config.lineEnding} onChange={e => update('lineEnding', e.target.value as ConnectionConfig['lineEnding'])}>{['none','lf','cr','crlf'].map(value => <option key={value}>{value}</option>)}</select></label>
    <label>Timeout (ms)<input aria-label="Connection timeout" type="number" value={config.timeoutMs} onChange={e => update('timeoutMs', Number(e.target.value))}/></label>
    {errors.length > 0 && <p role="alert">{errors.join('. ')}</p>}
  </fieldset>
}
