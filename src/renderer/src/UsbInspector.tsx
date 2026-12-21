import { useId, useRef, useState } from 'react'
import { Usb } from 'lucide-react'
import type { UsbDevice, UsbDriverInfo } from '../../shared/contracts/usb'

export const usbClassification = (device: UsbDevice) => ({ composite: 'Composite USB device', hub: 'USB hub', device: 'USB device' })[device.classification]
export const usbName = (device: UsbDevice) => device.name || usbClassification(device)
const sourceLabels = { 'windows-pnp': 'Windows Plug and Play', 'linux-sysfs': 'Linux sysfs', 'macos-ioreg': 'macOS I/O Registry' }
const tabs = ['Overview', 'Descriptors', 'Interfaces', 'Serial ports', 'Drivers'] as const
type Tab = typeof tabs[number]
const reported = (value: string | number | undefined) => value === undefined || value === '' ? 'Not reported' : String(value)
const hex = (value: number | undefined) => value === undefined ? 'Not reported' : `0x${value.toString(16).padStart(2, '0').toUpperCase()}`
function Rows({ values }: { values: [string, string][] }) {
  return <dl className="usb-metadata">{values.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
}
function Driver({ driver }: { driver?: UsbDriverInfo }) {
  if (!driver || !Object.values(driver).some(Boolean)) return <p className="usb-empty">Driver details were not reported.</p>
  return <Rows values={[
    ['Driver', reported(driver.name)], ['Provider', reported(driver.provider)], ['Version', reported(driver.version)], ['INF file', reported(driver.inf)]
  ]}/>
}
export function UsbInspector({ device, stale, previousName }: { device?: UsbDevice; stale: boolean; previousName: string }) {
  const [tab, setTab] = useState<Tab>('Overview')
  const prefix = useId(), buttons = useRef<(HTMLButtonElement | null)[]>([])
  const removed = !device
  function moveTab(index: number, key: string) {
    const next = key === 'ArrowRight' ? (index + 1) % tabs.length : key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : key === 'Home' ? 0 : key === 'End' ? tabs.length - 1 : undefined
    if (next === undefined) return false
    setTab(tabs[next]); buttons.current[next]?.focus(); return true
  }
  return <section className="inspector panel" id="inspector" tabIndex={-1} aria-label="USB device inspector">
    <div className="panel-header"><div><h2>Device inspector</h2><p>USB inventory · read only</p></div><span className="pill">{removed ? 'REMOVED' : stale ? 'STALE OBSERVATION' : 'READ ONLY'}</span></div>
    <div className="inspector-body">
      <div className="device-title"><span className="large-icon"><Usb size={23}/></span><div><h2>{device ? usbName(device) : previousName}</h2><p>{device ? `${usbClassification(device)} · ${stale ? 'Last observed' : 'Discovered'}` : 'USB device removed · historical selection'}</p></div></div>
      {removed ? <p className="notice removal-notice" role="status">The selected USB device is no longer discovered. Live metadata has been cleared; its console history is preserved.</p> : <>
        {stale && <p className="notice" role="status">This USB observation could not be fully revalidated. Displayed metadata may be stale.</p>}
        <div className="usb-tabs" role="tablist" aria-label="USB device details">{tabs.map((name, index) => <button key={name} type="button" role="tab" id={`${prefix}-tab-${index}`} aria-controls={`${prefix}-panel-${index}`} aria-selected={tab === name} tabIndex={tab === name ? 0 : -1} ref={element => { buttons.current[index] = element }} onClick={() => setTab(name)} onKeyDown={event => { if (moveTab(index, event.key)) event.preventDefault() }}>{name}</button>)}</div>
        {tabs.map((name, index) => <div key={name} role="tabpanel" className="usb-tab-panel" id={`${prefix}-panel-${index}`} aria-labelledby={`${prefix}-tab-${index}`} hidden={tab !== name} tabIndex={0}>
          {name === 'Overview' && <><Rows values={[
            ['Discovery status', stale ? 'Last observed · not opened' : 'Discovered · not opened'], ['Classification', usbClassification(device)], ['Transport', 'USB'], ['Manufacturer', reported(device.manufacturer)],
            ['Vendor ID', reported(device.vendorId)], ['Product ID', reported(device.productId)], ['Discovery source', sourceLabels[device.source]], ['Reported interfaces / functions', String(device.interfaces.length)], ['Associated serial ports', device.serialPorts.length ? device.serialPorts.join(', ') : 'None reported']
          ]}/><p className="notice">Read-only OS inventory. Discovery does not establish communication availability. USB control transfers and physical communication are disabled.</p></>}
          {name === 'Descriptors' && <><p className="usb-note">Descriptor fields reported by the operating system. Missing values have not been queried from the device.</p><Rows values={[
            ['Vendor ID', reported(device.vendorId)], ['Product ID', reported(device.productId)], ['Revision', reported(device.revision)], ['Device class', hex(device.deviceClass)], ['Device subclass', hex(device.deviceSubclass)], ['Device protocol', hex(device.deviceProtocol)], ['Bus number', reported(device.busNumber)], ['Device address', reported(device.deviceAddress)]
          ]}/></>}
          {name === 'Interfaces' && <><p className="usb-note">{device.source === 'windows-pnp' ? 'Windows may expose OS functions or collections rather than every USB interface. This list is not a complete USB configuration descriptor.' : 'Only interfaces reported by the operating system are shown.'}</p>{device.interfaces.length ? device.interfaces.map((item, itemIndex) => <section className="usb-interface" key={itemIndex}><h3>{item.name || (item.interfaceNumber === undefined ? 'Reported OS function' : `Interface ${item.interfaceNumber}`)}</h3><Rows values={[
            ['Record type', item.kind === 'function' ? 'OS function' : 'USB interface'], ['Interface number', reported(item.interfaceNumber)], ['Alternate setting', reported(item.alternateSetting)], ['Class', hex(item.interfaceClass)], ['Subclass', hex(item.interfaceSubclass)], ['Protocol', hex(item.interfaceProtocol)], ['OS class', reported(item.osClass)], ['Serial ports', item.serialPorts.length ? item.serialPorts.join(', ') : 'None reported']
          ]}/></section>) : <p className="usb-empty">No interface information reported.</p>}</>}
          {name === 'Serial ports' && <><p className="usb-note">Ports associated with this USB device by OS identity. They are also listed in the serial-port section, and are not additional USB devices.</p>{device.serialPorts.length ? <ul className="usb-port-list">{device.serialPorts.map(path => <li key={path}>{path}<span>Discovered · read only</span></li>)}</ul> : <p className="usb-empty">No associated serial ports reported.</p>}</>}
          {name === 'Drivers' && <><section className="usb-interface"><h3>Device driver</h3><Driver driver={device.driver}/></section>{device.interfaces.filter(item => item.driver).map((item, itemIndex) => <section className="usb-interface" key={itemIndex}><h3>{item.name || (item.interfaceNumber === undefined ? 'OS function driver' : `Interface ${item.interfaceNumber} driver`)}</h3><Driver driver={item.driver}/></section>)}<p className="usb-note">Driver information is read only. PortScope does not install or modify drivers.</p></>}
        </div>)}
      </>}
    </div>
  </section>
}
