import { expect, it, vi } from 'vitest'
import { MockSerialTransport } from './transports'
import { LineSession } from './line-session'
import type { ConnectionConfig } from '../../shared/contracts/transport'
const config: ConnectionConfig = { path: 'mock', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs: 1000 }
it('assembles fragmented replies and discards unsolicited lines in combined chunks', async () => {
  const transport = new MockSerialTransport(); await transport.connect(config); const session = new LineSession(transport)
  const pending = session.request('READ', 1000); transport.receive(new TextEncoder().encode('PO')); transport.receive(new TextEncoder().encode('NG\nEXTRA\n'))
  expect(await pending).toBe('PONG'); session.dispose(); await transport.disconnect()
})
it('rejects duplicate requests and prevents stale replies after timeout', async () => {
  vi.useFakeTimers()
  try { const transport = new MockSerialTransport(); await transport.connect(config); const session = new LineSession(transport)
    const pending = session.request('READ', 10); const rejected = expect(pending).rejects.toThrow('timed out')
    await expect(session.request('NEXT', 10)).rejects.toThrow('pending'); await vi.advanceTimersByTimeAsync(10); await rejected
    transport.receive(new TextEncoder().encode('LATE\n')); await expect(session.request('NEXT', 10)).rejects.toThrow('Reconnect required'); session.dispose()
  } finally { vi.useRealTimers() }
})
it('rejects pending requests on loss and removes listeners on disposal', async () => {
  const transport = new MockSerialTransport(); await transport.connect(config); const session = new LineSession(transport)
  const pending = session.request('READ', 1000); transport.lose(); await expect(pending).rejects.toThrow('Connection closed'); session.dispose(); await transport.disconnect()
})
