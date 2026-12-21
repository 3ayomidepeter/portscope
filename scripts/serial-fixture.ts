// Shared only by opt-in Linux integration tests and the separate Electron test
// entry. No production entry imports this module or its native serial factory.
import { SerialPort } from 'serialport'
import { isMainThread } from 'node:worker_threads'
import { assertOwnedEndpoint, type SerialFixture } from './python-serial.cjs'
import { ConnectionManager } from '../src/main/services/connection-manager'
import { SerialTransport } from '../src/main/services/transports'
import type { SerialHandle } from '../src/main/services/injected-serial'
import type { ConnectionConfig } from '../src/shared/contracts/transport'

export function createNativeSession(fixture: SerialFixture, timeoutMs = 2000) {
  if (!isMainThread) throw new Error('Native serial fixtures require the process main thread; run Vitest with the forks pool')
  assertOwnedEndpoint(fixture, fixture.path)
  const counters = { txBytes: 0, rxBytes: 0, rxChunks: 0 }
  const handles: SerialPort[] = [], transports: SerialTransport[] = []
  const configuration: ConnectionConfig = { path: fixture.path, baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs }
  const createTransport = () => {
    const transport = new SerialTransport(config => {
      assertOwnedEndpoint(fixture, config.path)
      // Actual @serialport/bindings-cpp selected by serialport. No binding
      // override, TCP socket, symlink, caller-provided path or mock is accepted.
      const handle = new SerialPort({ path: config.path, baudRate: config.baudRate, dataBits: config.dataBits, stopBits: config.stopBits,
        parity: config.parity, rtscts: config.flowControl === 'rtscts', xon: config.flowControl === 'xonxoff', xoff: config.flowControl === 'xonxoff', autoOpen: false })
      handles.push(handle)
      return handle as unknown as SerialHandle
    }, { onBytes: (direction, count) => { if (direction === 'tx') counters.txBytes += count; else { counters.rxBytes += count; counters.rxChunks++ } } })
    transports.push(transport)
    return transport
  }
  const manager = new ConnectionManager(createTransport, { config: () => ({ ...configuration }), label: 'Python virtual serial fixture', versionFromReply: reply => /^FW (\d+\.\d+\.\d+)$/.exec(reply)?.[1] })
  return { manager, counters, handles, transports, configuration, createTransport }
}
export type NativeSerialSession = ReturnType<typeof createNativeSession>
